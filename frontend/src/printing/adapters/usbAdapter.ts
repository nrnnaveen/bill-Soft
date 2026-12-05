import { uint8ToBase64 } from '../escpos';
import { BluetoothPrinterNative, getElectronBridge } from './nativeBridge';
import {
  detectPrinterPlatform,
  PrinterAdapter,
  PrinterConfig,
  PrinterDevice,
  PrinterStatus,
} from './types';

let webUsbSelectedDevice: any = null;
let electronSelectedUsb: { id: string; name: string } | null = null;

export const usbAdapter: PrinterAdapter = {
  type: 'usb',
  label: 'USB Wired / USB OTG',

  isSupported(): boolean {
    const platform = detectPrinterPlatform();
    if (platform === 'android' || platform === 'electron') return true;
    return typeof navigator !== 'undefined' && Boolean((navigator as any).usb);
  },

  async discoverDevices(): Promise<PrinterDevice[]> {
    const platform = detectPrinterPlatform();

    if (platform === 'android') {
      const res = await BluetoothPrinterNative.getUsbDevices();
      return (res.devices || []).map((d) => ({
        id: String(d.deviceId),
        name: d.name,
        connectionType: 'usb',
        details: `VID:${d.vendorId} PID:${d.productId}${d.isPrinterClass ? ' • Printer' : ''}`,
      }));
    }

    if (platform === 'electron') {
      const bridge = getElectronBridge();
      if (!bridge?.listUsbPrinters) {
        throw new Error('Desktop USB bridge is unavailable.');
      }
      const res = await bridge.listUsbPrinters();
      return (res.printers || []).map((p) => ({
        id: p.id,
        name: p.name,
        connectionType: 'usb',
        details: p.type === 'direct_dev' ? 'Direct USB Port' : 'OS Printer Spooler',
        isDefault: p.isDefault,
      }));
    }

    // Browser WebUSB (Chrome/Edge in HTTPS/localhost)
    const navUsb = typeof navigator !== 'undefined' ? (navigator as any).usb : null;
    if (!navUsb) {
      throw new Error('USB printing is not supported in this browser. Use Chrome/Edge or the Desktop App.');
    }
    const dev = await navUsb.requestDevice({ filters: [{ classCode: 7 }] }).catch(() => null)
      || await navUsb.requestDevice({ filters: [] });
    if (!dev) return [];
    webUsbSelectedDevice = dev;
    return [{
      id: `webusb:${dev.vendorId}:${dev.productId}`,
      name: dev.productName || `USB Printer (${dev.vendorId}:${dev.productId})`,
      connectionType: 'usb',
      details: `WebUSB VID:${dev.vendorId} PID:${dev.productId}`,
    }];
  },

  async connect(deviceId: string, deviceName?: string): Promise<PrinterStatus> {
    const platform = detectPrinterPlatform();

    if (platform === 'android') {
      const numericId = Number(deviceId);
      if (isNaN(numericId)) {
        throw new Error('Printer not found: Invalid Android USB device ID.');
      }
      const res = await BluetoothPrinterNative.connectUsb({ deviceId: numericId });
      return {
        connected: res.connected,
        connectionType: 'usb',
        deviceId: String(res.deviceId ?? deviceId),
        deviceName: res.deviceName || deviceName || 'USB OTG Printer',
        message: res.connected ? 'Printer connected.' : 'Printer is unavailable.',
      };
    }

    if (platform === 'electron') {
      electronSelectedUsb = { id: deviceId, name: deviceName || deviceId };
      return {
        connected: true,
        connectionType: 'usb',
        deviceId,
        deviceName: deviceName || deviceId,
        message: 'Printer connected.',
      };
    }

    // Browser WebUSB
    if (!webUsbSelectedDevice) {
      throw new Error('Printer not found. Click Search USB Printers to authorize your USB device.');
    }
    await webUsbSelectedDevice.open();
    if (webUsbSelectedDevice.configuration === null) {
      await webUsbSelectedDevice.selectConfiguration(1);
    }
    const iface = webUsbSelectedDevice.configuration?.interfaces?.[0];
    if (!iface) {
      throw new Error('Unsupported USB device: no USB interface available.');
    }
    await webUsbSelectedDevice.claimInterface(iface.interfaceNumber);
    return {
      connected: true,
      connectionType: 'usb',
      deviceId,
      deviceName: webUsbSelectedDevice.productName || deviceName || 'WebUSB Printer',
      message: 'Printer connected.',
    };
  },

  async disconnect(): Promise<void> {
    const platform = detectPrinterPlatform();
    if (platform === 'android') {
      await BluetoothPrinterNative.disconnectUsb();
    } else if (platform === 'electron') {
      electronSelectedUsb = null;
    } else if (webUsbSelectedDevice?.opened) {
      await webUsbSelectedDevice.close();
    }
  },

  async getStatus(): Promise<PrinterStatus> {
    const platform = detectPrinterPlatform();
    if (platform === 'android') {
      const res = await BluetoothPrinterNative.getUsbStatus();
      return {
        connected: res.connected,
        connectionType: 'usb',
        deviceId: res.deviceId != null ? String(res.deviceId) : null,
        deviceName: res.deviceName,
      };
    }
    if (platform === 'electron') {
      return {
        connected: Boolean(electronSelectedUsb),
        connectionType: 'usb',
        deviceId: electronSelectedUsb?.id || null,
        deviceName: electronSelectedUsb?.name || null,
      };
    }
    return {
      connected: Boolean(webUsbSelectedDevice?.opened),
      connectionType: 'usb',
      deviceId: webUsbSelectedDevice ? `webusb:${webUsbSelectedDevice.vendorId}:${webUsbSelectedDevice.productId}` : null,
      deviceName: webUsbSelectedDevice?.productName || null,
    };
  },

  async printRaw(bytes: Uint8Array, config: PrinterConfig): Promise<void> {
    const platform = detectPrinterPlatform();

    if (platform === 'android') {
      let status = await this.getStatus();
      if (!status.connected) {
        if (config.defaultDeviceId) {
          status = await this.connect(config.defaultDeviceId, config.defaultDeviceName || undefined);
        } else {
          throw new Error('Printer disconnected. Connect your USB OTG printer first.');
        }
      }
      const res = await BluetoothPrinterNative.printRawUsb({ dataBase64: uint8ToBase64(bytes) });
      if (!res.printed) throw new Error('Printing failed.');
      return;
    }

    if (platform === 'electron') {
      const targetId = electronSelectedUsb?.id || config.defaultDeviceId;
      if (!targetId) {
        throw new Error('Printer disconnected. Please select a USB printer in Settings.');
      }
      const bridge = getElectronBridge();
      if (!bridge?.printUsbPrinter) {
        throw new Error('Desktop USB bridge is unavailable.');
      }
      const res = await bridge.printUsbPrinter(targetId, uint8ToBase64(bytes));
      if (!res.ok) {
        throw new Error(res.error || 'Printing failed.');
      }
      return;
    }

    // Browser WebUSB
    if (!webUsbSelectedDevice?.opened) {
      throw new Error('Printer disconnected. Please reconnect your WebUSB printer.');
    }
    const iface = webUsbSelectedDevice.configuration?.interfaces?.[0];
    const alt = iface?.alternates?.[0];
    const outEp = alt?.endpoints?.find((ep: any) => ep.direction === 'out');
    if (!outEp) {
      throw new Error('Unsupported USB device: no bulk OUT endpoint.');
    }
    await webUsbSelectedDevice.transferOut(outEp.endpointNumber, bytes);
  },
};
