import { uint8ToBase64 } from '../escpos';
import { BluetoothPrinterNative } from './nativeBridge';
import {
  detectPrinterPlatform,
  PrinterAdapter,
  PrinterConfig,
  PrinterDevice,
  PrinterStatus,
} from './types';

async function ensureAndroidBluetoothReady(): Promise<void> {
  const perm = await BluetoothPrinterNative.ensurePermissions();
  if (!perm.granted) {
    throw new Error('Permission required: Please allow Bluetooth permissions.');
  }
  const bt = await BluetoothPrinterNative.isBluetoothEnabled();
  if (!bt.available) {
    throw new Error('Printer is unavailable: Bluetooth hardware not found.');
  }
  if (!bt.enabled) {
    throw new Error('Printer is unavailable: Please turn on Bluetooth.');
  }
}

export const bluetoothClassicAdapter: PrinterAdapter = {
  type: 'bluetooth_classic',
  label: 'Bluetooth Classic (SPP)',

  isSupported(): boolean {
    return detectPrinterPlatform() === 'android';
  },

  async discoverDevices(): Promise<PrinterDevice[]> {
    if (!this.isSupported()) {
      throw new Error('Bluetooth Classic is supported on Android devices.');
    }
    await ensureAndroidBluetoothReady();
    const res = await BluetoothPrinterNative.scanDevices();
    return (res.devices || []).map((d) => ({
      id: d.address,
      name: d.name || 'Bluetooth Printer',
      connectionType: 'bluetooth_classic',
      details: `${d.address}${d.bonded ? ' • Paired' : ''}`,
      bonded: d.bonded,
    }));
  },

  async connect(deviceId: string, deviceName?: string): Promise<PrinterStatus> {
    if (!this.isSupported()) {
      throw new Error('Bluetooth Classic is supported on Android devices.');
    }
    await ensureAndroidBluetoothReady();
    const res = await BluetoothPrinterNative.connect({ address: deviceId });
    return {
      connected: res.connected,
      connectionType: 'bluetooth_classic',
      deviceId: res.deviceAddress || deviceId,
      deviceName: res.deviceName || deviceName || deviceId,
      message: res.connected ? 'Printer connected.' : 'Printer is unavailable.',
    };
  },

  async disconnect(): Promise<void> {
    if (!this.isSupported()) return;
    await BluetoothPrinterNative.disconnect();
  },

  async getStatus(): Promise<PrinterStatus> {
    if (!this.isSupported()) {
      return { connected: false, connectionType: 'bluetooth_classic', deviceId: null, deviceName: null };
    }
    const res = await BluetoothPrinterNative.getStatus();
    return {
      connected: res.connected,
      connectionType: 'bluetooth_classic',
      deviceId: res.deviceAddress,
      deviceName: res.deviceName,
    };
  },

  async printRaw(bytes: Uint8Array, config: PrinterConfig): Promise<void> {
    if (!this.isSupported()) {
      throw new Error('Bluetooth Classic printing is supported on Android devices.');
    }
    await ensureAndroidBluetoothReady();
    let status = await this.getStatus();
    if (!status.connected) {
      if (config.defaultDeviceId) {
        status = await this.connect(config.defaultDeviceId, config.defaultDeviceName || undefined);
      } else {
        throw new Error('Printer disconnected. Please select and connect a Bluetooth printer.');
      }
    }
    const res = await BluetoothPrinterNative.printRaw({ dataBase64: uint8ToBase64(bytes) });
    if (!res.printed) {
      throw new Error('Printing failed.');
    }
  },
};
