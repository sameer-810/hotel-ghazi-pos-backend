#!/usr/bin/env node
/**
 * Test script for thermal printer connection
 * Usage: node test-printer.js [printer-id]
 */

const ThermalPrinterService = require('./print-service.js');

const printerService = new ThermalPrinterService();
const printerId = process.argv[2] || 'thermal-80';

console.log(`\n🔍 Testing printer: ${printerId}\n`);

printerService.testPrinter(printerId)
  .then(result => {
    console.log('✅ Connection Successful!');
    console.log(`   Printer: ${result.printer}`);

    // Try to print a test bill
    console.log('\n📄 Printing test bill...\n');

    const testBill = {
      billNo: '001',
      billType: 'TEST PRINT',
      restName: 'AL-GAZI',
      restSub: 'Multi-Cuisine Restaurant',
      timestamp: new Date().toLocaleString('en-IN'),
      items: [
        { name: 'Veg Fried Rice', qty: 1, amount: 120 },
        { name: 'Butter Naan', qty: 2, amount: 80 },
        { name: 'Chai', qty: 1, amount: 30 }
      ],
      total: 230,
      paymentMethod: 'Cash'
    };

    const buffer = printerService.formatBill(testBill);
    return printerService.print(printerId, buffer);
  })
  .then(result => {
    console.log('✅ Print Successful!');
    console.log(`   ${result.printer}`);
    process.exit(0);
  })
  .catch(err => {
    console.error('❌ Connection Failed!\n');
    console.error(`   Error: ${err.message}`);
    console.error('\n📋 Troubleshooting:');
    console.error('   1. Check printer IP address in print-service.js');
    console.error('   2. Ensure printer is powered on');
    console.error('   3. Verify printer is on same network');
    console.error('   4. Check port 9100 is open');
    process.exit(1);
  });
