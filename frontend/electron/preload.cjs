const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  isElectron: true,
  platform: process.platform,
  printInvoice: () => ipcRenderer.invoke('print-invoice'),
  saveBackupFile: (data, defaultFilename) => ipcRenderer.invoke('save-backup', { data, defaultFilename }),
  openBackupFile: () => ipcRenderer.invoke('open-backup'),
  testNetworkPrinter: (ip, port) => ipcRenderer.invoke('printer-tcp-test', { ip, port }),
  printNetworkPrinter: (ip, port, dataBase64) => ipcRenderer.invoke('printer-tcp-print', { ip, port, dataBase64 }),
  listUsbPrinters: () => ipcRenderer.invoke('printer-list-usb'),
  printUsbPrinter: (printerId, dataBase64) => ipcRenderer.invoke('printer-usb-print', { printerId, dataBase64 }),
});
