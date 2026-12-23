const mongoose = require('mongoose');
const Expense = require('../models/Expense');
const Category = require('../models/ExpenseCategory');
const Department = require('../models/ExpenseDepartment');
const Audit = require('../models/AuditLog');
const respond = require('./response');

const operationSchema = new mongoose.Schema(
  {
    user: mongoose.ObjectId,
    key: String,
    request: String,
    result: Object,
  },
  { timestamps: true },
);
operationSchema.index({ user: 1, key: 1 }, { unique: true });
const Operation = mongoose.model('ExpenseOperation', operationSchema);
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
function check(condition, status, message) {
  if (!condition) throw Object.assign(new Error(message), { status });
}
function validateChange(old, input, manager, version, remove) {
  check(!old?.isReimbursedViaPayroll, 409, 'Reimbursed expenses are locked');
  check(
    manager || old?.status !== 'Approved',
    403,
    'Approved expenses are locked',
  );
  if (version)
    check(
      old?.updatedAt?.toISOString() === version.replaceAll('"', ''),
      412,
      'Expense changed. Review the latest version.',
    );
  if (remove) {
    check(
      manager || old?.status === 'Pending',
      403,
      'Only pending expenses may be deleted',
    );
    return;
  }
  check(
    input.amount !== null && input.exchangeRate !== null,
    400,
    'Invalid amount or rate',
  );
  const amount = Number(input.amount ?? old?.amount);
  check(Number.isFinite(amount) && amount > 0, 400, 'Enter a positive amount');
  if ((input.currency ?? old?.currency) === 'USD') {
    const rate = Number(input.exchangeRate ?? old?.exchangeRate);
    check(
      Number.isFinite(rate) && rate > 0,
      400,
      'USD requires a positive exchange rate',
    );
  }
  return manager ? input.status || old?.status || 'Pending' : 'Pending';
}

async function apply(req, manager, session) {
  const { user, method, params } = req;
  const input = req.body || {};
  const creating = method === 'POST';
  const removing = method === 'DELETE';
  const cid = input.clientExpenseId;
  let old;
  if (creating && cid != null) {
    check(
      typeof cid === 'string' && uuid.test(cid),
      400,
      'Invalid clientExpenseId',
    );
    const existing = await Expense.findOne({
      createdBy: user._id,
      clientExpenseId: cid,
    }).session(session);
    if (existing) return existing.toObject();
  }
  if (!creating) {
    old = await Expense.findById(params.id).session(session);
    check(old, 404, 'Expense not found');
    check(manager || old.createdBy?.equals(user._id), 403, 'Access denied');
  }
  const status = validateChange(
    old,
    input,
    manager,
    req.get('If-Match'),
    removing,
  );
  const doc = old || new Expense({ createdBy: user._id, clientExpenseId: cid });
  if (removing) {
    await doc.deleteOne({ session });
  } else {
    for (const key of [
      'description',
      'amount',
      'currency',
      'exchangeRate',
      'category',
      'department',
      'paymentMethod',
      'notes',
      'date',
      'clientId',
    ]) {
      if (input[key] !== undefined)
        doc[key] = key === 'clientId' ? input[key] || null : input[key];
    }
    // Owners can resubmit a corrected expense. A status-only review requires a manager.
    if (!manager && doc.status === 'Rejected' && !creating)
      check(doc.isModified(), 403, 'Edit the expense before resubmitting it');
    if (creating)
      doc.voucherNumber =
        'EXP-' + (cid || String(doc._id)).replaceAll('-', '').toUpperCase();
    if (creating || status !== doc.status) {
      doc.status = status;
      doc.approvedBy = status === 'Approved' ? user._id : undefined;
      doc.approvedAt = status === 'Approved' ? new Date() : undefined;
      doc.rejectionReason =
        status === 'Rejected' ? input.rejectionReason : undefined;
    }
    await doc.validate();
    for (const [Model, name] of [
      [Category, doc.category],
      [Department, doc.department],
    ]) {
      if (name)
        await Model.updateOne(
          { name },
          { $setOnInsert: { createdBy: user._id } },
          { upsert: true, session },
        );
    }
    await doc.save({ session });
  }
  await new Audit({
    clientId: doc._id,
    action: removing
      ? 'EXPENSE_DELETED'
      : creating
        ? 'EXPENSE_CREATED'
        : 'EXPENSE_UPDATED',
    details: {
      description: doc.description,
      amount: doc.amount,
      category: doc.category,
      status: doc.status,
      reason: doc.rejectionReason,
    },
    user: user.username,
  }).save({ session });
  if (removing) return null;
  await doc.populate({
    path: 'createdBy',
    select: 'username',
    options: { session },
  });
  await doc.populate({
    path: 'clientId',
    select: 'companyName',
    options: { session },
  });
  return doc.toObject();
}

// Commit the mutation, audit record and replay result together, including deletes.
const write = (canManage) => async (req, res) => {
  try {
    const key = req.get('Idempotency-Key');
    const manager = canManage(req.user);
    const filter = { user: req.user._id, key };
    const request = JSON.stringify([
      req.method,
      req.params.id,
      req.get('If-Match'),
      req.body,
      manager,
    ]);
    if (key) check(uuid.test(key), 400, 'Invalid operation key');
    let result;
    for (let attempt = 0; ; attempt++) {
      try {
        result = await mongoose.connection.transaction(async (session) => {
          if (key) {
            const prior = await Operation.findOne(filter).session(session);
            if (prior) {
              check(
                prior.request === request,
                409,
                'Operation changed. Review before retry.',
              );
              return prior.result;
            }
          }
          const data = await apply(req, manager, session);
          if (key)
            await new Operation({ ...filter, request, result: data }).save({
              session,
            });
          return data;
        });
        break;
      } catch (err) {
        if (err.code !== 11000 || attempt >= 2) throw err;
      }
    }
    return respond(
      res,
      req.method === 'POST' ? 201 : 200,
      true,
      'Expense saved',
      result,
    );
  } catch (error) {
    const status =
      error.status ||
      (['ValidationError', 'CastError'].includes(error.name) ? 400 : 500);
    if (status === 500)
      console.error('Expense write failed', error.name, error.code);
    return respond(
      res,
      status,
      false,
      status === 500 ? 'Could not save expense' : error.message,
    );
  }
};
module.exports = { write, validateChange };
