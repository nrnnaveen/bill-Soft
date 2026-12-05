import { Invoice, ShopSettings } from '../../services/api';
import {
  buildInvoiceReceiptBytes,
  buildTestReceiptBytes,
  ReceiptWidthMm,
} from '../escpos';
import { bleAdapter } from './bleAdapter';
import { bluetoothClassicAdapter } from './bluetoothClassicAdapter';
import { networkAdapter } from './networkAdapter';
import {
  detectPrinterPlatform,
  PrinterAdapter,
  PrinterConfig,
  PrinterConnectionType,
  PrinterDevice,
  PrinterPlatform,
  PrinterStatus,
} from './types';
import { usbAdapter } from './usbAdapter';

const CONFIG_STORAGE_KEY = 'shop_billing_printer_config_v2';

const ALL_ADAPTERS: Record<PrinterConnectionType, PrinterAdapter> = {
  bluetooth_classic: bluetoothClassicAdapter,
  ble: bleAdapter,
  usb: usbAdapter,
  network: networkAdapter,
};

let activePrintLock = false;

function getDefaultConnectionForPlatform(platform: PrinterPlatform): PrinterConnectionType {
  if (platform === 'android') return 'bluetooth_classic';
  if (platform === 'electron') return 'usb';
  return 'usb';
}

export const printerManager = {
  getPlatform(): PrinterPlatform {
    return detectPrinterPlatform();
  },

  getSupportedAdapters(): PrinterAdapter[] {
    return Object.values(ALL_ADAPTERS).filter((a) => a.isSupported());
  },

  getConfig(): PrinterConfig {
    const platform = detectPrinterPlatform();
    const fallback: PrinterConfig = {
      connectionType: getDefaultConnectionForPlatform(platform),
      paperWidthMm: 58,
      defaultDeviceId: localStorage.getItem('shop_billing_bt_printer_addr'),
      defaultDeviceName: localStorage.getItem('shop_billing_bt_printer_name'),
      networkIp: '',
      networkPort: 9100,
    };

    try {
      const raw = localStorage.getItem(CONFIG_STORAGE_KEY);
      if (!raw) return fallback;
      const parsed = JSON.parse(raw) as Partial<PrinterConfig>;
      const conn = parsed.connectionType && ALL_ADAPTERS[parsed.connectionType]?.isSupported()
        ? parsed.connectionType
        : fallback.connectionType;
      return {
        connectionType: conn,
        paperWidthMm: parsed.paperWidthMm === 80 ? 80 : 58,
        defaultDeviceId: parsed.defaultDeviceId ?? fallback.defaultDeviceId,
        defaultDeviceName: parsed.defaultDeviceName ?? fallback.defaultDeviceName,
        networkIp: parsed.networkIp || '',
        networkPort: Number(parsed.networkPort) || 9100,
      };
    } catch {
      return fallback;
    }
  },

  saveConfig(partial: Partial<PrinterConfig>): PrinterConfig {
    const next = { ...this.getConfig(), ...partial };
    localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(next));
    return next;
  },

  setPaperWidth(width: ReceiptWidthMm): PrinterConfig {
    return this.saveConfig({ paperWidthMm: width });
  },

  getAdapter(type?: PrinterConnectionType): PrinterAdapter {
    const cfg = this.getConfig();
    const chosen = type || cfg.connectionType;
    return ALL_ADAPTERS[chosen];
  },

  async discover(type?: PrinterConnectionType): Promise<PrinterDevice[]> {
    const adapter = this.getAdapter(type);
    if (!adapter.isSupported()) {
      throw new Error(`${adapter.label} is not supported on this device.`);
    }
    return adapter.discoverDevices();
  },

  async connect(deviceId: string, deviceName?: string, type?: PrinterConnectionType): Promise<PrinterStatus> {
    const cfg = this.getConfig();
    const targetType = type || cfg.connectionType;
    const adapter = this.getAdapter(targetType);
    if (!adapter.isSupported()) {
      throw new Error(`${adapter.label} is not supported on this device.`);
    }
    const status = await adapter.connect(deviceId, deviceName);
    if (status.connected) {
      this.saveConfig({
        connectionType: targetType,
        defaultDeviceId: status.deviceId || deviceId,
        defaultDeviceName: status.deviceName || deviceName || deviceId,
      });
    }
    return status;
  },

  async reconnect(): Promise<PrinterStatus> {
    const cfg = this.getConfig();
    if (cfg.connectionType === 'network') {
      if (!cfg.networkIp) throw new Error('Please enter a network printer IP address first.');
      const status = await this.connect(`${cfg.networkIp}:${cfg.networkPort}`, undefined, 'network');
      return { ...status, message: 'Printer connection restored.' };
    }
    if (!cfg.defaultDeviceId) {
      throw new Error('Printer not found: No saved default printer.');
    }
    const status = await this.connect(cfg.defaultDeviceId, cfg.defaultDeviceName || undefined, cfg.connectionType);
    return { ...status, message: 'Printer connection restored.' };
  },

  async disconnect(type?: PrinterConnectionType): Promise<void> {
    const adapter = this.getAdapter(type);
    await adapter.disconnect();
  },

  async getStatus(type?: PrinterConnectionType): Promise<PrinterStatus> {
    const adapter = this.getAdapter(type);
    if (!adapter.isSupported()) {
      return { connected: false, connectionType: adapter.type, deviceId: null, deviceName: null };
    }
    return adapter.getStatus();
  },

  async printTestReceipt(settings: ShopSettings): Promise<void> {
    if (activePrintLock) {
      throw new Error('A print job is already in progress. Please wait.');
    }
    activePrintLock = true;
    try {
      const cfg = this.getConfig();
      const adapter = this.getAdapter(cfg.connectionType);
      if (!adapter.isSupported()) {
        throw new Error(`${adapter.label} is not supported on this platform.`);
      }
      const bytes = buildTestReceiptBytes(settings, cfg.paperWidthMm);
      await adapter.printRaw(bytes, cfg);
    } finally {
      activePrintLock = false;
    }
  },

  async printInvoiceReceipt(invoice: Invoice, settings: ShopSettings): Promise<void> {
    if (activePrintLock) {
      throw new Error('A print job is already in progress. Please wait.');
    }
    activePrintLock = true;
    try {
      const cfg = this.getConfig();
      const adapter = this.getAdapter(cfg.connectionType);
      if (!adapter.isSupported()) {
        throw new Error(`${adapter.label} is not supported on this platform.`);
      }
      const bytes = buildInvoiceReceiptBytes(invoice, settings, cfg.paperWidthMm);
      await adapter.printRaw(bytes, cfg);
    } finally {
      activePrintLock = false;
    }
  },
};
