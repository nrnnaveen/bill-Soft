import { uint8ToBase64 } from '../escpos';
import { BluetoothPrinterNative } from './nativeBridge';
import {
  detectPrinterPlatform,
  PrinterAdapter,
  PrinterConfig,
  PrinterDevice,
  PrinterStatus,
} from './types';

async function ensureAndroidBleReady(): Promise<void> {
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

export const bleAdapter: PrinterAdapter = {
  type: 'ble',
  label: 'Bluetooth Low Energy (BLE)',

  isSupported(): boolean {
    return detectPrinterPlatform() === 'android';
  },

  async discoverDevices(): Promise<PrinterDevice[]> {
    if (!this.isSupported()) {
      throw new Error('BLE thermal printing is supported on Android devices.');
    }
    await ensureAndroidBleReady();
    const res = await BluetoothPrinterNative.scanBleDevices();
    return (res.devices || []).map((d) => ({
      id: d.address,
      name: d.name || 'BLE Printer',
      connectionType: 'ble',
      details: `${d.address} • BLE`,
      bonded: d.bonded,
    }));
  },

  async connect(deviceId: string, deviceName?: string): Promise<PrinterStatus> {
    if (!this.isSupported()) {
      throw new Error('BLE thermal printing is supported on Android devices.');
    }
    await ensureAndroidBleReady();
    const res = await BluetoothPrinterNative.connectBle({ address: deviceId });
    return {
      connected: res.connected,
      connectionType: 'ble',
      deviceId: res.deviceAddress || deviceId,
      deviceName: res.deviceName || deviceName || deviceId,
      message: res.connected ? 'Printer connected.' : 'Printer is unavailable.',
    };
  },

  async disconnect(): Promise<void> {
    if (!this.isSupported()) return;
    await BluetoothPrinterNative.disconnectBle();
  },

  async getStatus(): Promise<PrinterStatus> {
    if (!this.isSupported()) {
      return { connected: false, connectionType: 'ble', deviceId: null, deviceName: null };
    }
    const res = await BluetoothPrinterNative.getBleStatus();
    return {
      connected: res.connected,
      connectionType: 'ble',
      deviceId: res.deviceAddress,
      deviceName: res.deviceName,
    };
  },

  async printRaw(bytes: Uint8Array, config: PrinterConfig): Promise<void> {
    if (!this.isSupported()) {
      throw new Error('BLE thermal printing is supported on Android devices.');
    }
    await ensureAndroidBleReady();
    let status = await this.getStatus();
    if (!status.connected) {
      if (config.defaultDeviceId) {
        status = await this.connect(config.defaultDeviceId, config.defaultDeviceName || undefined);
      } else {
        throw new Error('Printer disconnected. Please select and connect a BLE printer.');
      }
    }
    const res = await BluetoothPrinterNative.printRawBle({ dataBase64: uint8ToBase64(bytes) });
    if (!res.printed) {
      throw new Error('Printing failed.');
    }
  },
};
