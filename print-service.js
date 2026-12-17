const net = require('net');

/**
 * ESC/POS Thermal Printer Service
 * Supports 80mm and 58mm thermal printers via USB/Network
 */
class ThermalPrinterService {
  constructor() {
    this.printers = {
      'thermal-80': { host: 'localhost', port: 9100, name: 'Thermal 80mm' },
      'thermal-58': { host: 'localhost', port: 9101, name: 'Thermal 58mm' },
      'pos-1': { host: 'localhost', port: 9102, name: 'POS Printer 1' },
      'pos-2': { host: 'localhost', port: 9103, name: 'POS Printer 2' },
    };
  }

  /**
   * ESC/POS Command Builder
   */
  static escPos = {
    // Reset printer
    reset: () => Buffer.from([0x1b, 0x40]),

    // Print and feed
    printFeed: (lines = 1) => Buffer.from([0x0a].repeat(lines)),

    // Set alignment: 0=left, 1=center, 2=right
    align: (align = 0) => Buffer.from([0x1b, 0x61, align]),

    // Set font size: 0=normal, 1=tall, 2=wide, 3=tall+wide
    fontSize: (size = 0) => Buffer.from([0x1d, 0x21, size]),

    // Bold on/off
    bold: (on = true) => Buffer.from([0x1b, on ? 0x45 : 0x46, 0x01]),

    // Underline on/off
    underline: (on = true) => Buffer.from([on ? [0x1b, 0x2d, 0x01] : [0x1b, 0x2d, 0x00]].flat()),

    // Cut paper (full cut)
    cut: () => Buffer.from([0x1d, 0x56, 0x00]),

    // Partial cut
    partialCut: () => Buffer.from([0x1d, 0x56, 0x01]),

    // Open cash drawer
    openDrawer: () => Buffer.from([0x1b, 0x70, 0x00, 0x32, 0x00]),

    // Print QR Code
    qr: (text) => {
      const data = Buffer.from(text, 'utf-8');
      const size = data.length;
      return Buffer.concat([
        Buffer.from([0x1d, 0x28, 0x6b]),
        Buffer.from([size & 0xff, (size >> 8) & 0xff]),
        Buffer.from([0x31, 0x50, 0x30]),
        data
      ]);
    }
  };

  /**
   * Connect to printer and send data
   */
  async print(printerId, buffer, timeout = 5000) {
    const printer = this.printers[printerId];
    if (!printer) {
      throw new Error(`Printer not found: ${printerId}`);
    }

    return new Promise((resolve, reject) => {
      const client = net.createConnection(
        { host: printer.host, port: printer.port },
        () => {
          client.write(buffer);
          client.end();
        }
      );

      const timer = setTimeout(() => {
        client.destroy();
        reject(new Error(`Print timeout for ${printer.name}`));
      }, timeout);

      client.on('end', () => {
        clearTimeout(timer);
        resolve({ success: true, printer: printer.name });
      });

      client.on('error', (err) => {
        clearTimeout(timer);
        reject(new Error(`Connection failed for ${printer.name}: ${err.message}`));
      });
    });
  }

  /**
   * Format bill for thermal printer
   */
  formatBill(billData) {
    const {
      billNo,
      billType,
      items,
      total,
      paymentMethod,
      timestamp,
      restName,
      restSub
    } = billData;

    let buffer = Buffer.from([]);
    const E = ThermalPrinterService.escPos;

    // Reset
    buffer = Buffer.concat([buffer, E.reset()]);

    // Restaurant name (centered, large)
    buffer = Buffer.concat([buffer, E.align(1), E.fontSize(3)]);
    buffer = Buffer.concat([buffer, Buffer.from(restName || 'AL-GAZI', 'utf-8'), E.printFeed()]);

    // Subtitle
    if (restSub) {
      buffer = Buffer.concat([buffer, E.fontSize(0), Buffer.from(restSub, 'utf-8'), E.printFeed()]);
    }

    // Bill type
    buffer = Buffer.concat([
      buffer,
      E.printFeed(),
      E.align(1),
      Buffer.from('═══════════════════════', 'utf-8'),
      E.printFeed(),
      Buffer.from(billType, 'utf-8'),
      E.printFeed(),
      Buffer.from('═══════════════════════', 'utf-8'),
      E.printFeed(2)
    ]);

    // Bill details
    buffer = Buffer.concat([
      buffer,
      E.align(0),
      E.fontSize(0),
      Buffer.from(`Order #${billNo}`, 'utf-8'),
      E.printFeed(),
      Buffer.from(timestamp || new Date().toLocaleString('en-IN'), 'utf-8'),
      E.printFeed(2)
    ]);

    // Items header
    buffer = Buffer.concat([
      buffer,
      Buffer.from('QTY  ITEM              AMT', 'utf-8'),
      E.printFeed(),
      Buffer.from('───────────────────────', 'utf-8'),
      E.printFeed()
    ]);

    // Items
    if (Array.isArray(items)) {
      items.forEach(item => {
        const qty = String(item.qty || 1).padEnd(4);
        const name = String(item.name || '').substring(0, 15).padEnd(15);
        const amt = String(item.amount || 0).padStart(5);
        buffer = Buffer.concat([
          buffer,
          Buffer.from(`${qty} ${name} ${amt}`, 'utf-8'),
          E.printFeed()
        ]);
      });
    }

    // Total
    buffer = Buffer.concat([
      buffer,
      Buffer.from('───────────────────────', 'utf-8'),
      E.printFeed(),
      E.fontSize(2),
      Buffer.from(`TOTAL: ₹${total || 0}`, 'utf-8'),
      E.printFeed(),
      E.fontSize(0),
      E.printFeed()
    ]);

    // Payment method
    if (paymentMethod) {
      buffer = Buffer.concat([
        buffer,
        Buffer.from(`Payment: ${paymentMethod}`, 'utf-8'),
        E.printFeed()
      ]);
    }

    // Footer
    buffer = Buffer.concat([
      buffer,
      E.printFeed(),
      E.align(1),
      Buffer.from('Thank you, visit again!', 'utf-8'),
      E.printFeed(2)
    ]);

    // Cut
    buffer = Buffer.concat([buffer, E.partialCut()]);

    return buffer;
  }

  /**
   * Test connection to printer
   */
  async testPrinter(printerId) {
    const printer = this.printers[printerId];
    if (!printer) {
      throw new Error(`Printer not found: ${printerId}`);
    }

    return new Promise((resolve, reject) => {
      const client = net.createConnection(
        { host: printer.host, port: printer.port },
        () => {
          client.destroy();
          resolve({ success: true, printer: printer.name });
        }
      );

      const timer = setTimeout(() => {
        client.destroy();
        reject(new Error(`${printer.name} is not responding`));
      }, 2000);

      client.on('error', (err) => {
        clearTimeout(timer);
        reject(new Error(`${printer.name} connection failed: ${err.message}`));
      });
    });
  }
}

module.exports = ThermalPrinterService;
