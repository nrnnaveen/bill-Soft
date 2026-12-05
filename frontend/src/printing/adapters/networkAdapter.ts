import { uint8ToBase64 } from '../escpos';
import { BluetoothPrinterNative, getElectronBridge } from './nativeBridge';
import {
  detectPrinterPlatform,
  PrinterAdapter,
  PrinterConfig,
  PrinterDevice,
  PrinterStatus,
} from './types';

let lastVerifiedEndpoint: { ip: string; port: number } | null = null;

export const networkAdapter: PrinterAdapter = {
  type: 'network',
  label: 'Wi-Fi / Ethernet (TCP/IP)',

  isSupported(): boolean {
    const platform = detectPrinterPlatform();
    // Raw TCP/IP port 9100 is supported natively on Android APK and Electron Desktop
    return platform === 'android' || platform === 'electron';
  },

  async discoverDevices(): Promise<PrinterDevice[]> {
    return [];
  },

  async connect(deviceId: string): Promise<PrinterStatus> {
    const [ipPart, portPart] = deviceId.split(':');
    const ip = (ipPart || '').trim();
    const port = Number(portPart) || 9100;
    if (!ip) throw new Error('Printer IP address is required.');

    const platform = detectPrinterPlatform();
    if (platform === 'android') {
      await BluetoothPrinterNative.testNetworkPrinter({ ip, port });
    } else if (platform === 'electron') {
      const bridge = getElectronBridge();
      if (!bridge?.testNetworkPrinter) {
        throw new Error('Desktop network printer bridge is unavailable.');
      }
      const res = await bridge.testNetworkPrinter(ip, port);
      if (!res.ok) {
        throw new Error(res.error || 'Printer is unavailable.');
      }
    } else {
      throw new Error('Direct TCP/IP printer sockets require the Desktop App or Android APK.');
    }

    lastVerifiedEndpoint = { ip, port };
    return {
      connected: true,
      connectionType: 'network',
      deviceId: `${ip}:${port}`,
      deviceName: `Network Printer (${ip}:${port})`,
      message: 'Printer connected.',
    };
  },

  async disconnect(): Promise<void> {
    lastVerifiedEndpoint = null;
  },

  async getStatus(): Promise<PrinterStatus> {
    return {
      connected: Boolean(lastVerifiedEndpoint),
      connectionType: 'network',
      deviceId: lastVerifiedEndpoint ? `${lastVerifiedEndpoint.ip}:${lastVerifiedEndpoint.port}` : null,
      deviceName: lastVerifiedEndpoint ? `Network Printer (${lastVerifiedEndpoint.ip}:${lastVerifiedEndpoint.port})` : null,
    };
  },

  async printRaw(bytes: Uint8Array, config: PrinterConfig): Promise<void> {
    const ip = (config.networkIp || '').trim();
    const port = Number(config.networkPort) || 9100;
    if (!ip) {
      throw new Error('Printer is unavailable: Please configure the network printer IP address.');
    }

    const b64 = uint8ToBase64(bytes);
    const platform = detectPrinterPlatform();

    if (platform === 'android') {
      const res = await BluetoothPrinterNative.printRawNetwork({ ip, port, dataBase64: b64 });
      if (!res.printed) throw new Error('Printing failed.');
      lastVerifiedEndpoint = { ip, port };
      return;
    }

    if (platform === 'electron') {
      const bridge = getElectronBridge();
      if (!bridge?.printNetworkPrinter) {
        throw new Error('Desktop network printer bridge is unavailable.');
      }
      const res = await bridge.printNetworkPrinter(ip, port, b64);
      if (!res.ok) {
        throw new Error(res.error || 'Printing failed.');
      }
      lastVerifiedEndpoint = { ip, port };
      return;
    }

    throw new Error('Direct TCP/IP printing requires the Desktop App or Android APK.');
  },
};
