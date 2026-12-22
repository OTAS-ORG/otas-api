const express = require('express');
const router = express.Router();
const expenseController = require('../controllers/expenseController');
const { protect } = require('../middleware/authMiddleware');

router.use(protect);
// Only sync to servers with replay protection and the current account permissions.
router.get('/access', (req, res) => res.json({ success: true, statusCode: 200, data: {
  role: req.user.role, departments: req.user.departments.map(d => d.name)
} }));

router.get('/summary', expenseController.getExpenseSummary);
router.get('/departments', expenseController.getDepartments);
router.get('/categories', expenseController.getCategories);
router.post('/categories', expenseController.createCategory);
router.delete('/categories/:id', expenseController.deleteCategory);

router.get('/', expenseController.getExpenses);
router.get('/:id', expenseController.getExpenseById);
router.post('/', expenseController.createExpense);
router.put('/:id', expenseController.updateExpense);
router.delete('/:id', expenseController.deleteExpense);

module.exports = router;
