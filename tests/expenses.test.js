const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { validateChange } = require('../utils/expenseWrite');
const mongoose = require('mongoose');
const User = require('../models/User');
const Expense = require('../models/Expense');
const Audit = require('../models/AuditLog');
const express = require('express');
const { MongoMemoryReplSet } = require('mongodb-memory-server-core');

test('amount, rate, approval, payroll and stale version checks', () => {
  const old = { status: 'Pending', amount: 1, updatedAt: new Date() };
  for (const patch of [{ amount: -1 }, { currency: 'USD', exchangeRate: 0 }])
    assert.throws(() => validateChange(old, patch, false), { status: 400 });
  assert.throws(() => validateChange(old, {}, true, 'stale'), { status: 412 });
  assert.throws(
    () => validateChange({ ...old, status: 'Approved' }, {}, false),
    { status: 403 },
  );
  assert.throws(
    () =>
      validateChange(
        { ...old, isReimbursedViaPayroll: true },
        {},
        true,
        null,
        true,
      ),
    { status: 409 },
  );
  assert.equal(
    validateChange({ ...old, status: 'Rejected' }, {}, false),
    'Pending',
  );
});

test(
  'replica set: expense login, CRUD, idempotency, approval, reporting and conflict protection',
  { skip: !process.env.MONGOMS_SYSTEM_BINARY && !process.env.RUN_MONGO_TESTS },
  async (t) => {
    const repl = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    t.after(async () => {
      await mongoose.disconnect();
      await repl.stop();
    });
    require('../models/Department');
    require('../models/Client');
    const app = express();
    app.use(express.json());
    app.use('/auth', require('../routes/authRoutes'));
    app.use('/expenses', require('../routes/expenseRoutes'));
    await mongoose.connect(repl.getUri());
    await Promise.all(
      Object.values(mongoose.models)
        .filter((m) => m.modelName.startsWith('Expense'))
        .map((m) => m.init()),
    );
    const server = app.listen(0, '127.0.0.1');
    t.after(() => server.close());
    async function request(
      token,
      method,
      path,
      body,
      headers = {},
      code = 200,
    ) {
      const res = await fetch(
        'http://127.0.0.1:' + server.address().port + path,
        {
          method,
          headers: {
            Authorization: 'Bearer ' + token,
            'Content-Type': 'application/json',
            ...headers,
          },
          body: JSON.stringify(body),
        },
      );
      const json = await res.json();
      assert.equal(res.status, code, JSON.stringify(json));
      return json.data;
    }
    async function login(username, role) {
      const password = randomUUID();
      await User.create({ username, role, password });
      return (await request('', 'POST', '/auth/login', { username, password }))
        .token;
    }
    const user = await login('staff', 'User'),
      admin = await login('admin', 'Admin');
    assert.equal((await request(user, 'GET', '/expenses/access')).role, 'User');
    const item = {
      clientExpenseId: randomUUID(),
      amount: 5,
      currency: 'USD',
      exchangeRate: 3500,
      description: 'Fuel',
      category: 'Travel',
      status: 'Approved',
    };
    const headers = { 'Idempotency-Key': randomUUID() };
    const create = () => request(user, 'POST', '/expenses', item, headers, 201);
    const [e, duplicate] = await Promise.all([create(), create()]);
    assert.equal(duplicate._id, e._id);
    assert.equal(e.status, 'Pending');
    assert.equal((await create())._id, e._id);
    assert.equal(
      (await request(user, 'POST', '/expenses', item, {}, 201))._id,
      e._id,
    );
    await request(
      user,
      'POST',
      '/expenses',
      { ...item, amount: 99 },
      headers,
      409,
    );
    assert.equal(await Expense.countDocuments(), 1);
    const path = '/expenses/' + e._id;
    const edit = { 'If-Match': e.updatedAt, 'Idempotency-Key': randomUUID() };
    const edited = await request(user, 'PUT', path, { amount: 6 }, edit);
    assert.equal(
      (await request(user, 'PUT', path, { amount: 6 }, edit)).updatedAt,
      edited.updatedAt,
    );
    await request(
      user,
      'PUT',
      path,
      { amount: 7 },
      { 'If-Match': e.updatedAt },
      412,
    );
    const approved = await request(admin, 'PUT', path, { status: 'Approved' });
    assert.ok(approved.approvedAt);
    await request(user, 'DELETE', path, undefined, {}, 403);
    assert.equal(
      (await request(admin, 'GET', '/expenses/summary')).statusBreakdown[0]
        .total,
      21000,
    );
    const del = { 'Idempotency-Key': randomUUID() };
    for (let i = 0; i < 2; i++)
      await request(admin, 'DELETE', path, undefined, del);
    assert.equal(await Expense.countDocuments(), 0);
    assert.equal(await Audit.countDocuments({ clientId: e._id }), 4);
    const other = await login('other', 'User');
    const fresh = await request(
      user,
      'POST',
      '/expenses',
      { amount: 250, description: 'Taxi', category: 'Travel' },
      {},
      201,
    );
    const url = '/expenses/' + fresh._id;
    await request(other, 'GET', url, undefined, {}, 403);
    await request(other, 'DELETE', url, undefined, {}, 403);
    const finance = await require('../models/Department').create({
      name: 'Finance',
    });
    await User.updateOne(
      { username: 'other' },
      { $set: { departments: [finance._id] } },
    );
    assert.equal((await request(other, 'GET', '/expenses')).total, 1);
    const rejected = await request(other, 'PUT', url, {
      status: 'Rejected',
      rejectionReason: 'Missing receipt',
    });
    assert.equal(rejected.rejectionReason, 'Missing receipt');
    await request(user, 'DELETE', url, undefined, {}, 403);
    const pending = { status: 'Pending' };
    await request(user, 'PUT', url, pending, {}, 403);
    await request(user, 'PUT', url, { ...pending, amount: 250 }, {}, 403);
    const reopened = await request(other, 'PUT', url, pending, {
      'If-Match': rejected.updatedAt,
    });
    assert.equal(reopened.status, 'Pending');
    assert.equal(reopened.rejectionReason, undefined);
    const approvedAgain = await request(admin, 'PUT', url, { status: 'Approved' });
    await request(user, 'PUT', url, pending, {}, 403);
    await request(admin, 'PUT', url, pending, { 'If-Match': rejected.updatedAt }, 412);
    const reset = await request(admin, 'PUT', url, pending, {
      'If-Match': approvedAgain.updatedAt,
    });
    assert.equal(reset.status, 'Pending');
    assert.equal(reset.approvedAt, undefined);
    assert.equal(reset.approvedBy, undefined);
    assert.equal(reset.amount, fresh.amount);
    await request(other, 'PUT', url, {
      status: 'Rejected',
      rejectionReason: 'Missing receipt',
    });
    const resubmitted = await request(user, 'PUT', url, { notes: 'Provided' });
    assert.equal(resubmitted.status, 'Pending');
    assert.equal(resubmitted.rejectionReason, undefined);
    await Expense.updateOne(
      { _id: fresh._id },
      { $set: { isReimbursedViaPayroll: true } },
    );
    await request(admin, 'PUT', url, pending, {}, 409);
    await request(admin, 'DELETE', url, undefined, {}, 409);
    await request(other, 'PUT', url, { amount: 800 }, {}, 409);
  },
);
