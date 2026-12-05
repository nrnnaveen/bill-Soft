import { ReceiptWidthMm } from '../escpos';

export type PrinterPlatform = 'android' | 'electron' | 'browser';

export type PrinterConnectionType =
  | 'bluetooth_classic'
  | 'ble'
  | 'usb'
  | 'network';

export interface PrinterDevice {
  id: string; // Bluetooth MAC address, USB deviceId/path, or IP:port
  name: string;
  connectionType: PrinterConnectionType;
  details?: string;
  bonded?: boolean;
  isDefault?: boolean;
}

export interface PrinterStatus {
  connected: boolean;
  connectionType: PrinterConnectionType | null;
  deviceId: string | null;
  deviceName: string | null;
  message?: string;
}

export interface PrinterConfig {
  connectionType: PrinterConnectionType;
  paperWidthMm: ReceiptWidthMm;
  defaultDeviceId: string | null;
  defaultDeviceName: string | null;
  networkIp: string;
  networkPort: number;
}

export interface PrinterAdapter {
  readonly type: PrinterConnectionType;
  readonly label: string;
  isSupported(): boolean;
  discoverDevices(): Promise<PrinterDevice[]>;
  connect(deviceId: string, deviceName?: string): Promise<PrinterStatus>;
  disconnect(): Promise<void>;
  getStatus(): Promise<PrinterStatus>;
  printRaw(bytes: Uint8Array, config: PrinterConfig): Promise<void>;
}

export function detectPrinterPlatform(): PrinterPlatform {
  if (typeof window !== 'undefined') {
    if ((window as any).electronAPI?.isElectron) {
      return 'electron';
    }
    const cap = (window as any).Capacitor;
    if (cap?.isNativePlatform?.() && cap?.getPlatform?.() === 'android') {
      return 'android';
    }
  }
  return 'browser';
}
