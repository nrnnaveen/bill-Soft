import { registerPlugin } from '@capacitor/core';

export interface NativeDeviceRecord {
  name: string;
  address: string;
  bonded: boolean;
}

export interface NativeUsbDeviceRecord {
  deviceId: number;
  vendorId: number;
  productId: number;
  name: string;
  isPrinterClass: boolean;
  hasPermission: boolean;
}

export interface BluetoothPrinterNativePlugin {
  isBluetoothEnabled(): Promise<{ available: boolean; enabled: boolean }>;
  ensurePermissions(): Promise<{ granted: boolean }>;
  // Bluetooth Classic
  getPairedDevices(): Promise<{ devices: NativeDeviceRecord[] }>;
  scanDevices(): Promise<{ devices: NativeDeviceRecord[] }>;
  connect(options: { address: string }): Promise<{ connected: boolean; deviceName: string | null; deviceAddress: string | null }>;
  disconnect(): Promise<{ connected: boolean }>;
  getStatus(): Promise<{ connected: boolean; deviceName: string | null; deviceAddress: string | null }>;
  printRaw(options: { dataBase64: string }): Promise<{ printed: boolean; bytesWritten: number }>;
  // BLE
  scanBleDevices(): Promise<{ devices: NativeDeviceRecord[] }>;
  connectBle(options: { address: string }): Promise<{ connected: boolean; deviceName: string | null; deviceAddress: string | null }>;
  disconnectBle(): Promise<{ connected: boolean }>;
  getBleStatus(): Promise<{ connected: boolean; deviceName: string | null; deviceAddress: string | null }>;
  printRawBle(options: { dataBase64: string }): Promise<{ printed: boolean; bytesWritten: number }>;
  // USB OTG
  getUsbDevices(): Promise<{ devices: NativeUsbDeviceRecord[] }>;
  connectUsb(options: { deviceId: number }): Promise<{ connected: boolean; deviceName: string | null; deviceId: number | null }>;
  disconnectUsb(): Promise<{ connected: boolean }>;
  getUsbStatus(): Promise<{ connected: boolean; deviceName: string | null; deviceId: number | null }>;
  printRawUsb(options: { dataBase64: string }): Promise<{ printed: boolean; bytesWritten: number }>;
  // Network TCP/IP
  testNetworkPrinter(options: { ip: string; port: number }): Promise<{ ok: boolean }>;
  printRawNetwork(options: { ip: string; port: number; dataBase64: string }): Promise<{ printed: boolean; bytesWritten: number }>;
}

export const BluetoothPrinterNative = registerPlugin<BluetoothPrinterNativePlugin>('BluetoothPrinter');

export interface ElectronPrinterBridge {
  isElectron?: boolean;
  platform?: string;
  testNetworkPrinter?: (ip: string, port: number) => Promise<{ ok: boolean; error?: string }>;
  printNetworkPrinter?: (ip: string, port: number, dataBase64: string) => Promise<{ ok: boolean; bytesWritten?: number; error?: string }>;
  listUsbPrinters?: () => Promise<{ ok: boolean; printers: Array<{ id: string; name: string; type: string; isDefault?: boolean }> }>;
  printUsbPrinter?: (printerId: string, dataBase64: string) => Promise<{ ok: boolean; bytesWritten?: number; error?: string }>;
}

export function getElectronBridge(): ElectronPrinterBridge | null {
  if (typeof window !== 'undefined' && (window as any).electronAPI?.isElectron) {
    return (window as any).electronAPI as ElectronPrinterBridge;
  }
  return null;
}
