const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const net = require('net');
const { spawn } = require('child_process');

let mainWindow;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 850,
    minWidth: 960,
    minHeight: 680,
    title: 'Shop Billing & Inventory Management',
    icon: path.join(__dirname, '../public/pwa-512x512.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });

  mainWindow.setMenuBarVisibility(false);

  const devUrl = process.env.ELECTRON_START_URL;
  if (devUrl) {
    mainWindow.loadURL(devUrl);
  } else {
    mainWindow.loadFile(path.join(__dirname, '../dist/index.html'));
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// Native A4 Print IPC
ipcMain.handle('print-invoice', async (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) return { success: false, error: 'Window not found' };

  return new Promise((resolve) => {
    win.webContents.print(
      {
        silent: false,
        printBackground: true,
        pageSize: 'A4',
        margins: {
          marginType: 'none',
        },
      },
      (success, failureReason) => {
        if (!success) {
          resolve({ success: false, error: failureReason });
        } else {
          resolve({ success: true });
        }
      }
    );
  });
});

// Network ESC/POS TCP/IP Connectivity Test
ipcMain.handle('printer-tcp-test', async (_event, { ip, port }) => {
  const host = String(ip || '').trim();
  const portNum = Number(port) || 9100;
  if (!host) return { ok: false, error: 'Printer IP address is required.' };
  if (portNum < 1 || portNum > 65535) return { ok: false, error: 'Invalid TCP port.' };

  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(res);
    };
    socket.setTimeout(4000);
    socket.on('connect', () => finish({ ok: true }));
    socket.on('timeout', () => finish({ ok: false, error: `Connection timed out (${host}:${portNum}).` }));
    socket.on('error', (err) => finish({ ok: false, error: err.message || 'Printer is unavailable.' }));
    socket.connect(portNum, host);
  });
});

// Network ESC/POS TCP/IP Raw Print
ipcMain.handle('printer-tcp-print', async (_event, { ip, port, dataBase64 }) => {
  const host = String(ip || '').trim();
  const portNum = Number(port) || 9100;
  if (!host) return { ok: false, error: 'Printer IP address is required.' };
  if (!dataBase64) return { ok: false, error: 'No print data provided.' };

  const buffer = Buffer.from(dataBase64, 'base64');
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(res);
    };
    socket.setTimeout(5000);
    socket.on('connect', () => {
      socket.write(buffer, (writeErr) => {
        if (writeErr) {
          finish({ ok: false, error: writeErr.message || 'Failed writing to network printer.' });
        } else {
          socket.end(() => finish({ ok: true, bytesWritten: buffer.length }));
        }
      });
    });
    socket.on('timeout', () => finish({ ok: false, error: `Network printer timed out (${host}:${portNum}).` }));
    socket.on('error', (err) => finish({ ok: false, error: err.message || 'Network printer connection failed.' }));
    socket.connect(portNum, host);
  });
});

// List Desktop System & Direct USB Thermal Printers
ipcMain.handle('printer-list-usb', async (event) => {
  const printers = [];
  const win = BrowserWindow.fromWebContents(event.sender);

  // 1. Linux direct /dev/usb/lp* character devices
  if (process.platform === 'linux') {
    try {
      const usbDir = '/dev/usb';
      if (fs.existsSync(usbDir)) {
        for (const entry of fs.readdirSync(usbDir)) {
          if (entry.startsWith('lp')) {
            const devPath = path.join(usbDir, entry);
            printers.push({
              id: devPath,
              name: `Direct USB Printer (${devPath})`,
              type: 'direct_dev',
              isDefault: false,
            });
          }
        }
      }
    } catch {
      // Ignore permission/listing issues
    }
  }

  // 2. OS Spooler Printers (Windows & Linux CUPS)
  if (win && typeof win.webContents.getPrintersAsync === 'function') {
    try {
      const osPrinters = await win.webContents.getPrintersAsync();
      for (const p of osPrinters) {
        printers.push({
          id: `spooler:${p.name}`,
          name: p.displayName || p.name,
          spoolerName: p.name,
          type: 'spooler',
          isDefault: Boolean(p.isDefault),
        });
      }
    } catch {
      // Ignore spooler query error
    }
  }

  return { ok: true, printers };
});

// Send Raw ESC/POS Bytes to Desktop USB / Spooler Printer
ipcMain.handle('printer-usb-print', async (_event, { printerId, dataBase64 }) => {
  if (!printerId) return { ok: false, error: 'No USB printer selected.' };
  if (!dataBase64) return { ok: false, error: 'No print data provided.' };

  const buffer = Buffer.from(dataBase64, 'base64');

  // Direct Linux /dev/usb/lp* write
  if (printerId.startsWith('/dev/usb/')) {
    try {
      fs.writeFileSync(printerId, buffer);
      return { ok: true, bytesWritten: buffer.length };
    } catch (err) {
      return {
        ok: false,
        error: `Cannot write to ${printerId}: ${err.message}. Ensure user is in 'lp' group or select CUPS printer.`,
      };
    }
  }

  if (printerId.startsWith('spooler:')) {
    const printerName = printerId.slice('spooler:'.length);
    if (process.platform === 'linux') {
      return new Promise((resolve) => {
        const proc = spawn('lp', ['-d', printerName, '-o', 'raw']);
        let stderr = '';
        proc.stderr.on('data', (d) => { stderr += d.toString(); });
        proc.on('error', (err) => resolve({ ok: false, error: `CUPS 'lp' error: ${err.message}` }));
        proc.on('close', (code) => {
          if (code === 0) resolve({ ok: true, bytesWritten: buffer.length });
          else resolve({ ok: false, error: stderr.trim() || `lp exited with code ${code}` });
        });
        proc.stdin.write(buffer);
        proc.stdin.end();
      });
    }

    if (process.platform === 'win32') {
      // Windows raw print via winspool.drv using PowerShell
      const psScript = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class RawPrinterHelper {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Ansi)]
  public class DOCINFOA {
    [MarshalAs(UnmanagedType.LPStr)] public string pDocName;
    [MarshalAs(UnmanagedType.LPStr)] public string pOutputFile;
    [MarshalAs(UnmanagedType.LPStr)] public string pDataType;
  }
  [DllImport("winspool.Drv", EntryPoint="OpenPrinterA", SetLastError=true, CharSet=CharSet.Ansi)]
  public static extern bool OpenPrinter(string szPrinter, out IntPtr hPrinter, IntPtr pd);
  [DllImport("winspool.Drv", EntryPoint="ClosePrinter", SetLastError=true)]
  public static extern bool ClosePrinter(IntPtr hPrinter);
  [DllImport("winspool.Drv", EntryPoint="StartDocPrinterA", SetLastError=true, CharSet=CharSet.Ansi)]
  public static extern bool StartDocPrinter(IntPtr hPrinter, Int32 level, [In, MarshalAs(UnmanagedType.LPStruct)] DOCINFOA di);
  [DllImport("winspool.Drv", EntryPoint="EndDocPrinter", SetLastError=true)]
  public static extern bool EndDocPrinter(IntPtr hPrinter);
  [DllImport("winspool.Drv", EntryPoint="StartPagePrinter", SetLastError=true)]
  public static extern bool StartPagePrinter(IntPtr hPrinter);
  [DllImport("winspool.Drv", EntryPoint="EndPagePrinter", SetLastError=true)]
  public static extern bool EndPagePrinter(IntPtr hPrinter);
  [DllImport("winspool.Drv", EntryPoint="WritePrinter", SetLastError=true)]
  public static extern bool WritePrinter(IntPtr hPrinter, IntPtr pBytes, Int32 dwCount, out Int32 dwWritten);
  public static void SendBytes(string printerName, byte[] bytes) {
    IntPtr hPrinter;
    if (!OpenPrinter(printerName, out hPrinter, IntPtr.Zero)) throw new Exception("OpenPrinter failed");
    try {
      var di = new DOCINFOA { pDocName = "ShopBillingReceipt", pDataType = "RAW" };
      if (!StartDocPrinter(hPrinter, 1, di)) throw new Exception("StartDocPrinter failed");
      try {
        if (!StartPagePrinter(hPrinter)) throw new Exception("StartPagePrinter failed");
        IntPtr pUnmanaged = Marshal.AllocCoTaskMem(bytes.Length);
        Marshal.Copy(bytes, 0, pUnmanaged, bytes.Length);
        int written = 0;
        bool ok = WritePrinter(hPrinter, pUnmanaged, bytes.Length, out written);
        Marshal.FreeCoTaskMem(pUnmanaged);
        EndPagePrinter(hPrinter);
        if (!ok) throw new Exception("WritePrinter failed");
      } finally { EndDocPrinter(hPrinter); }
    } finally { ClosePrinter(hPrinter); }
  }
}
"@
$bytes = [Convert]::FromBase64String($env:RAW_PRINT_B64)
[RawPrinterHelper]::SendBytes($env:RAW_PRINTER_NAME, $bytes)
`;
      return new Promise((resolve) => {
        const proc = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
          env: { ...process.env, RAW_PRINT_B64: dataBase64, RAW_PRINTER_NAME: printerName },
        });
        let stderr = '';
        proc.stderr.on('data', (d) => { stderr += d.toString(); });
        proc.on('error', (err) => resolve({ ok: false, error: err.message }));
        proc.on('close', (code) => {
          if (code === 0) resolve({ ok: true, bytesWritten: buffer.length });
          else resolve({ ok: false, error: stderr.trim() || `Windows spooler exited with code ${code}` });
        });
      });
    }
  }

  return { ok: false, error: 'Unsupported desktop printer target.' };
});

// Native JSON Backup Save Dialog
ipcMain.handle('save-backup', async (event, { data, defaultFilename }) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    title: 'Export Shop Billing Backup',
    defaultPath: defaultFilename || 'shop-billing-backup.json',
    filters: [{ name: 'JSON Backup', extensions: ['json'] }],
  });

  if (canceled || !filePath) {
    return { success: false, canceled: true };
  }

  try {
    fs.writeFileSync(filePath, data, 'utf-8');
    return { success: true, filePath };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// Native JSON Backup Open Dialog
ipcMain.handle('open-backup', async (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const { canceled, filePaths } = await dialog.showOpenDialog(win, {
    title: 'Restore Shop Billing Backup',
    filters: [{ name: 'JSON Backup', extensions: ['json'] }],
    properties: ['openFile'],
  });

  if (canceled || !filePaths || filePaths.length === 0) {
    return { success: false, canceled: true };
  }

  try {
    const content = fs.readFileSync(filePaths[0], 'utf-8');
    return { success: true, content, filePath: filePaths[0] };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

app.whenReady().then(() => {
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
