import React, { useState, useRef } from 'react';
import { api, ShopSettings, resolveApiBase, setApiBase, isBackendUnavailableError } from '../services/api';
import { authService, AuthUser } from '../services/authService';
import { printerManager } from '../printing/adapters/printerManager';
import {
  PrinterConfig,
  PrinterConnectionType,
  PrinterDevice,
  PrinterStatus,
} from '../printing/adapters/types';
import { ReceiptWidthMm } from '../printing/escpos';
import { offlineStorage } from '../offline/storage';
import { syncEngine } from '../sync/syncEngine';
import { 
  Settings as SettingsIcon, 
  Upload, 
  Trash2, 
  Save, 
  CheckCircle2, 
  AlertCircle, 
  Building,
  Image,
  RefreshCw,
  Smartphone,
  Info,
  Server,
  Wifi,
  Lock,
  LogOut,
  UserCheck,
  Bluetooth,
  Printer,
  Usb,
  Globe
} from 'lucide-react';

interface SettingsProps {
  settings: ShopSettings;
  onSettingsUpdated: (updated: ShopSettings) => void;
  user?: AuthUser | null;
  onLogout?: () => void;
}

export const Settings: React.FC<SettingsProps> = ({ settings, onSettingsUpdated, user, onLogout }) => {
  const [formData, setFormData] = useState<Partial<ShopSettings>>({
    shop_name: settings.shop_name,
    address: settings.address,
    gstin: settings.gstin || '',
    email: settings.email || '',
    contact_no: settings.contact_no || '',
    state: settings.state,
    state_code: settings.state_code,
    invoice_prefix: settings.invoice_prefix,
    device_invoice_prefix: settings.device_invoice_prefix || 'INV-DEV1-',
    next_invoice_number: settings.next_invoice_number,
    default_terms: settings.default_terms,
    default_is_gst: settings.default_is_gst,
  });

  const [sealFile, setSealFile] = useState<File | null>(null);
  const [sealPreviewUrl, setSealPreviewUrl] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [isUploadingSeal, setIsUploadingSeal] = useState(false);
  const [isSyncing, setIsSyncing] = useState(false);

  // Server Sync URL state
  const [serverUrl, setServerUrl] = useState(() => resolveApiBase());
  const [isTestingServer, setIsTestingServer] = useState(false);

  // Change Password state
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmNewPassword, setConfirmNewPassword] = useState('');
  const [isUpdatingPassword, setIsUpdatingPassword] = useState(false);

  // Universal Thermal Printer state
  const supportedAdapters = React.useMemo(() => printerManager.getSupportedAdapters(), []);
  const [printerConfig, setPrinterConfig] = useState<PrinterConfig>(() => printerManager.getConfig());
  const [discoveredPrinters, setDiscoveredPrinters] = useState<PrinterDevice[]>([]);
  const [printerStatus, setPrinterStatus] = useState<PrinterStatus>({
    connected: false,
    connectionType: null,
    deviceId: null,
    deviceName: null,
  });
  const [isScanningPrinters, setIsScanningPrinters] = useState(false);
  const [isConnectingPrinter, setIsConnectingPrinter] = useState(false);
  const [isPrintingTest, setIsPrintingTest] = useState(false);
  const [printerError, setPrinterError] = useState<string | null>(null);
  const [printerSuccess, setPrinterSuccess] = useState<string | null>(null);

  React.useEffect(() => {
    printerManager
      .getStatus(printerConfig.connectionType)
      .then(setPrinterStatus)
      .catch(() => {});
  }, [printerConfig.connectionType]);

  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Sync formData whenever settings prop updates
  React.useEffect(() => {
    if (settings) {
      setFormData({
        shop_name: settings.shop_name,
        address: settings.address,
        gstin: settings.gstin || '',
        email: settings.email || '',
        contact_no: settings.contact_no || '',
        state: settings.state,
        state_code: settings.state_code,
        invoice_prefix: settings.invoice_prefix,
        device_invoice_prefix: settings.device_invoice_prefix || 'INV-DEV1-',
        next_invoice_number: settings.next_invoice_number,
        default_terms: settings.default_terms,
        default_is_gst: settings.default_is_gst,
      });
    }
  }, [settings]);

  // Handle local seal selection for preview
  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (!['image/png', 'image/jpeg', 'image/jpg', 'image/webp'].includes(file.type)) {
      setErrorMessage('Please select a PNG or JPEG image file.');
      return;
    }

    setSealFile(file);
    const objectUrl = URL.createObjectURL(file);
    setSealPreviewUrl(objectUrl);
    setErrorMessage(null);
  };

  // Upload the selected seal
  const handleUploadSeal = async () => {
    if (!sealFile) return;

    try {
      setIsUploadingSeal(true);
      setErrorMessage(null);
      try {
        const updated = await api.uploadSeal(sealFile);
        const b64 = await api.getSealImageBase64();
        await offlineStorage.setSettings(updated, b64 || undefined);
        onSettingsUpdated(b64 ? ({ ...updated, cached_seal_base64: b64 } as any) : updated);
      } catch (apiErr) {
        console.warn('API unavailable, caching seal image locally as base64:', apiErr);
        await new Promise<void>((resolve, reject) => {
          const reader = new FileReader();
          reader.onloadend = async () => {
            try {
              const b64 = reader.result as string;
              const current = await offlineStorage.getSettings();
              const localUpdated = { ...current, seal_image_path: 'local://seal' };
              await offlineStorage.setSettings(localUpdated, b64);
              onSettingsUpdated({ ...localUpdated, cached_seal_base64: b64 } as any);
              resolve();
            } catch (e) {
              reject(e);
            }
          };
          reader.onerror = reject;
          reader.readAsDataURL(sealFile);
        });
      }
      setSealFile(null);
      setSealPreviewUrl(null);
      setSuccessMessage('Authorized seal image saved successfully!');
      setTimeout(() => setSuccessMessage(null), 4000);
    } catch (err: any) {
      setErrorMessage(err?.response?.data?.detail || err?.message || 'Failed to upload authorized seal image.');
    } finally {
      setIsUploadingSeal(false);
    }
  };

  // Delete seal image
  const handleDeleteSeal = async () => {
    if (!confirm('Are you sure you want to remove the authorized seal? Invoices will have a blank signature area.')) {
      return;
    }

    try {
      setIsUploadingSeal(true);
      setErrorMessage(null);
      try {
        const updated = await api.deleteSeal();
        await offlineStorage.setSettings(updated, null);
        onSettingsUpdated({ ...updated, cached_seal_base64: null } as any);
      } catch (apiErr) {
        console.warn('API unavailable, removing seal locally:', apiErr);
        const current = await offlineStorage.getSettings();
        const localUpdated = { ...current, seal_image_path: null };
        await offlineStorage.setSettings(localUpdated, null);
        onSettingsUpdated({ ...localUpdated, cached_seal_base64: null } as any);
      }
      setSealFile(null);
      setSealPreviewUrl(null);
      setSuccessMessage('Authorized seal removed. Seal area will remain blank on invoices.');
      setTimeout(() => setSuccessMessage(null), 4000);
    } catch (err: any) {
      setErrorMessage(err?.response?.data?.detail || err?.message || 'Failed to delete seal.');
    } finally {
      setIsUploadingSeal(false);
    }
  };

  // Save textual settings
  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      setIsSaving(true);
      setErrorMessage(null);
      let updated: ShopSettings;
      try {
        updated = await api.updateSettings(formData);
        await offlineStorage.setSettings(updated);
      } catch (apiErr) {
        if (!isBackendUnavailableError(apiErr)) throw apiErr;
        console.warn('API unavailable, saving settings locally:', apiErr);
        const current = await offlineStorage.getSettings();
        updated = {
          ...current,
          ...formData,
        } as ShopSettings;
        await offlineStorage.setSettings(updated);
      }
      onSettingsUpdated(updated);
      setSuccessMessage('Shop settings and billing preferences saved successfully!');
      setTimeout(() => setSuccessMessage(null), 4000);
    } catch (err: any) {
      setErrorMessage(err?.response?.data?.detail || err?.message || 'Failed to update shop settings.');
    } finally {
      setIsSaving(false);
    }
  };


  const handleManualSyncNow = async () => {
    try {
      setIsSyncing(true);
      setErrorMessage(null);
      await syncEngine.syncNow();
      setSuccessMessage('Synchronization with server completed!');
      setTimeout(() => setSuccessMessage(null), 4000);
    } catch (err: any) {
      setErrorMessage('Sync failed: ' + err.message);
    } finally {
      setIsSyncing(false);
    }
  };

  const handleSaveAndTestServer = async () => {
    setIsTestingServer(true);
    setErrorMessage(null);
    setSuccessMessage(null);
    try {
      setApiBase(serverUrl);
      const alive = await api.healthCheck();
      if (alive) {
        await syncEngine.syncNow();
        setSuccessMessage('Connected to backend server and synced successfully!');
        setTimeout(() => setSuccessMessage(null), 4000);
      } else {
        setErrorMessage('Server URL saved, but server is currently unreachable. App continues in Offline Mode.');
      }
    } catch (err: any) {
      setErrorMessage(err?.message || 'Could not reach server.');
    } finally {
      setIsTestingServer(false);
    }
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage(null);
    setSuccessMessage(null);
    if (newPassword !== confirmNewPassword) {
      setErrorMessage('New passwords do not match.');
      return;
    }
    try {
      setIsUpdatingPassword(true);
      await authService.changePassword(currentPassword, newPassword);
      setCurrentPassword('');
      setNewPassword('');
      setConfirmNewPassword('');
      setSuccessMessage('Account password updated successfully!');
      setTimeout(() => setSuccessMessage(null), 4000);
    } catch (err: any) {
      setErrorMessage(err?.message || 'Failed to update password.');
    } finally {
      setIsUpdatingPassword(false);
    }
  };

  const handleSelectConnectionType = (type: PrinterConnectionType) => {
    setPrinterError(null);
    setPrinterSuccess(null);
    setDiscoveredPrinters([]);
    const next = printerManager.saveConfig({ connectionType: type });
    setPrinterConfig(next);
  };

  const handleScanPrinters = async () => {
    setPrinterError(null);
    setPrinterSuccess(null);
    setIsScanningPrinters(true);
    try {
      const devices = await printerManager.discover(printerConfig.connectionType);
      setDiscoveredPrinters(devices);
      if (devices.length === 0) {
        setPrinterError('Printer not found. Ensure your printer is powered on, paired/plugged in, and try again.');
      }
    } catch (err: any) {
      setPrinterError(err?.message || 'Printer search failed.');
    } finally {
      setIsScanningPrinters(false);
    }
  };

  const handleConnectPrinter = async (device: PrinterDevice) => {
    setPrinterError(null);
    setPrinterSuccess(null);
    setIsConnectingPrinter(true);
    try {
      const status = await printerManager.connect(device.id, device.name, device.connectionType);
      setPrinterStatus(status);
      setPrinterConfig(printerManager.getConfig());
      setPrinterSuccess(status.message || `Printer connected: ${status.deviceName}`);
    } catch (err: any) {
      setPrinterError(err?.message || 'Printer is unavailable.');
    } finally {
      setIsConnectingPrinter(false);
    }
  };

  const handleConnectNetworkPrinter = async () => {
    setPrinterError(null);
    setPrinterSuccess(null);
    const ip = printerConfig.networkIp.trim();
    const port = Number(printerConfig.networkPort) || 9100;
    if (!ip) {
      setPrinterError('Please enter a valid printer IP address.');
      return;
    }
    setIsConnectingPrinter(true);
    try {
      const updated = printerManager.saveConfig({ networkIp: ip, networkPort: port, connectionType: 'network' });
      setPrinterConfig(updated);
      const status = await printerManager.connect(`${ip}:${port}`, `Network Printer (${ip}:${port})`, 'network');
      setPrinterStatus(status);
      setPrinterSuccess(status.message || 'Printer connected.');
    } catch (err: any) {
      setPrinterError(err?.message || 'Printer is unavailable.');
    } finally {
      setIsConnectingPrinter(false);
    }
  };

  const handleReconnectPrinter = async () => {
    setPrinterError(null);
    setPrinterSuccess(null);
    setIsConnectingPrinter(true);
    try {
      const status = await printerManager.reconnect();
      setPrinterStatus(status);
      setPrinterSuccess(status.message || 'Printer connection restored.');
    } catch (err: any) {
      setPrinterError(err?.message || 'Printer is unavailable.');
    } finally {
      setIsConnectingPrinter(false);
    }
  };

  const handleDisconnectPrinter = async () => {
    setPrinterError(null);
    setPrinterSuccess(null);
    try {
      await printerManager.disconnect(printerConfig.connectionType);
      setPrinterStatus({
        connected: false,
        connectionType: printerConfig.connectionType,
        deviceId: null,
        deviceName: null,
      });
      setPrinterSuccess('Printer disconnected.');
    } catch (err: any) {
      setPrinterError(err?.message || 'Failed to disconnect printer.');
    }
  };

  const handleReceiptWidthChange = (w: ReceiptWidthMm) => {
    const next = printerManager.setPaperWidth(w);
    setPrinterConfig(next);
  };

  const handleTestPrint = async () => {
    setPrinterError(null);
    setPrinterSuccess(null);
    setIsPrintingTest(true);
    try {
      await printerManager.printTestReceipt(settings);
      setPrinterSuccess('Sample receipt sent to thermal printer!');
    } catch (err: any) {
      setPrinterError(err?.message || 'Printing failed.');
    } finally {
      setIsPrintingTest(false);
    }
  };

  return (
    <div className="space-y-6 max-w-4xl">
      {/* Page Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-2xl font-bold tracking-tight text-slate-900 flex items-center gap-2">
            <SettingsIcon className="w-6 h-6 text-purple-600" /> Settings
          </h2>
        </div>

        <button
          onClick={handleManualSyncNow}
          disabled={isSyncing}
          className="flex items-center gap-2 px-4 py-2 bg-indigo-50 border border-indigo-200 text-indigo-700 hover:bg-indigo-100 rounded-xl text-xs font-semibold shadow-xs transition-colors self-start sm:self-auto"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${isSyncing ? 'animate-spin' : ''}`} />
          <span>{isSyncing ? 'Syncing...' : 'Sync Server Now'}</span>
        </button>
      </div>

      {/* Messages */}
      {successMessage && (
        <div className="p-4 bg-emerald-50 border border-emerald-200 rounded-2xl flex items-center gap-3 text-emerald-800 text-sm shadow-xs animate-in fade-in">
          <CheckCircle2 className="w-5 h-5 flex-shrink-0 text-emerald-600" />
          <span className="font-medium">{successMessage}</span>
        </div>
      )}

      {errorMessage && (
        <div className="p-4 bg-rose-50 border border-rose-200 rounded-2xl flex items-center gap-3 text-rose-800 text-sm shadow-xs animate-in fade-in">
          <AlertCircle className="w-5 h-5 flex-shrink-0 text-rose-600" />
          <span className="font-medium">{errorMessage}</span>
        </div>
      )}

      <form onSubmit={handleSaveSettings} className="space-y-6">
        {/* Section 1: Shop Details */}
        <div className="bg-white rounded-2xl border border-slate-200 p-6 shadow-xs space-y-4">
          <div className="border-b border-slate-100 pb-3">
            <h3 className="font-bold text-base text-slate-900 flex items-center gap-2">
              <Building className="w-4 h-4 text-indigo-600" /> Shop Details
            </h3>
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">
              Shop / Society Name <span className="text-rose-500">*</span>
            </label>
            <input
              type="text"
              required
              value={formData.shop_name}
              onChange={e => setFormData({ ...formData, shop_name: e.target.value })}
              className="w-full px-3.5 py-2 rounded-xl border border-slate-200 text-xs font-medium focus:ring-2 focus:ring-indigo-500 focus:outline-none"
            />
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">
              Complete Shop Address <span className="text-rose-500">*</span>
            </label>
            <textarea
              rows={2}
              required
              value={formData.address}
              onChange={e => setFormData({ ...formData, address: e.target.value })}
              className="w-full px-3.5 py-2 rounded-xl border border-slate-200 text-xs leading-relaxed focus:ring-2 focus:ring-indigo-500 focus:outline-none"
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                Shop GSTIN
              </label>
              <input
                type="text"
                value={formData.gstin || ''}
                onChange={e => setFormData({ ...formData, gstin: e.target.value.toUpperCase() })}
                placeholder="e.g. 33AAKAK0961H1ZP"
                className="w-full px-3.5 py-2 rounded-xl border border-slate-200 text-xs font-mono uppercase focus:ring-2 focus:ring-indigo-500 focus:outline-none"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                Contact Phone Number
              </label>
              <input
                type="text"
                value={formData.contact_no || ''}
                onChange={e => setFormData({ ...formData, contact_no: e.target.value })}
                placeholder="e.g. 8015913892"
                className="w-full px-3.5 py-2 rounded-xl border border-slate-200 text-xs focus:ring-2 focus:ring-indigo-500 focus:outline-none"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                Shop Email Address
              </label>
              <input
                type="email"
                value={formData.email || ''}
                onChange={e => setFormData({ ...formData, email: e.target.value })}
                placeholder="shop@example.com"
                className="w-full px-3.5 py-2 rounded-xl border border-slate-200 text-xs focus:ring-2 focus:ring-indigo-500 focus:outline-none"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-1">
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                Supplier State (Place of Supply)
              </label>
              <input
                type="text"
                value={formData.state}
                onChange={e => setFormData({ ...formData, state: e.target.value })}
                className="w-full px-3.5 py-2 rounded-xl border border-slate-200 text-xs focus:ring-2 focus:ring-indigo-500 focus:outline-none"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                State Code
              </label>
              <input
                type="text"
                value={formData.state_code}
                onChange={e => setFormData({ ...formData, state_code: e.target.value })}
                className="w-full px-3.5 py-2 rounded-xl border border-slate-200 text-xs font-mono focus:ring-2 focus:ring-indigo-500 focus:outline-none"
              />
            </div>
          </div>
        </div>

        {/* Section 2: Invoice Numbering */}
        <div className="bg-white rounded-2xl border border-slate-200 p-6 shadow-xs space-y-4">
          <h3 className="font-bold text-base text-slate-900 border-b border-slate-100 pb-3">
            Invoice Numbering
          </h3>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                Server Invoice Prefix
              </label>
              <input
                type="text"
                value={formData.invoice_prefix}
                onChange={e => setFormData({ ...formData, invoice_prefix: e.target.value })}
                placeholder="INV-"
                className="w-full px-3.5 py-2 rounded-xl border border-slate-200 text-xs font-mono uppercase focus:ring-2 focus:ring-indigo-500 focus:outline-none"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1 flex items-center gap-1">
                <Smartphone className="w-3.5 h-3.5 text-indigo-600" /> Device Offline Prefix
              </label>
              <input
                type="text"
                value={formData.device_invoice_prefix}
                onChange={e => setFormData({ ...formData, device_invoice_prefix: e.target.value })}
                placeholder="INV-DEV1-"
                className="w-full px-3.5 py-2 rounded-xl border border-slate-200 text-xs font-mono uppercase focus:ring-2 focus:ring-indigo-500 focus:outline-none"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                Next Sequence Number
              </label>
              <input
                type="number"
                min="1"
                value={formData.next_invoice_number}
                onChange={e => setFormData({ ...formData, next_invoice_number: Number(e.target.value) })}
                className="w-full px-3.5 py-2 rounded-xl border border-slate-200 text-xs font-mono focus:ring-2 focus:ring-indigo-500 focus:outline-none"
              />
            </div>
          </div>

          {/* Statutory Advice Box */}
          <div className="p-3.5 bg-amber-50 rounded-xl border border-amber-200 text-xs text-amber-900 flex items-start gap-2.5">
            <Info className="w-4 h-4 text-amber-600 flex-shrink-0 mt-0.5" />
            <div className="space-y-1">
              <span className="font-bold">Indian GST Rule 46(b) Notice:</span>
              <p className="leading-relaxed text-[11px] text-amber-800">
                Under GST rules, tax invoice numbers must be consecutive and unique for a financial year across all billing counters. 
                Configuring unique terminal prefixes (e.g. <code>REG1-</code>, <code>MOB1-</code>, <code>DEV1-</code>) avoids numbering collisions during offline operations. 
                Please verify your numbering scheme with your Chartered Accountant / Tax Advisor.
              </p>
            </div>
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">
              Standard Terms &amp; Conditions (Printed on bottom of invoice)
            </label>
            <textarea
              rows={4}
              value={formData.default_terms}
              onChange={e => setFormData({ ...formData, default_terms: e.target.value })}
              className="w-full px-3.5 py-2.5 rounded-xl border border-slate-200 text-xs font-mono leading-relaxed focus:ring-2 focus:ring-indigo-500 focus:outline-none"
            />
          </div>

          <div className="pt-2 flex justify-end">
            <button
              type="submit"
              disabled={isSaving}
              className="flex items-center gap-2 px-6 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-semibold text-xs shadow-md shadow-indigo-200 active:scale-95 transition-all"
            >
              <Save className="w-4 h-4" /> {isSaving ? 'Saving...' : 'Save Settings'}
            </button>
          </div>
        </div>
      </form>

      {/* Section 3: Authorized Seal */}
      <div className="bg-white rounded-2xl border border-slate-200 p-6 shadow-xs space-y-4">
        <div className="border-b border-slate-100 pb-3">
          <h3 className="font-bold text-base text-slate-900 flex items-center gap-2">
            <Image className="w-4 h-4 text-emerald-600" /> Authorized Seal
          </h3>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-12 gap-6 items-center">
          {/* Current Seal Preview (5 cols) */}
          <div className="md:col-span-5 flex flex-col items-center justify-center p-6 border-2 border-dashed border-slate-200 rounded-2xl bg-slate-50 min-h-[180px]">
            {sealPreviewUrl ? (
              <div className="text-center">
                <img
                  src={sealPreviewUrl}
                  alt="New Seal Preview"
                  className="max-h-28 max-w-44 object-contain mx-auto mb-2 shadow-xs rounded-lg"
                />
                <span className="text-[11px] font-semibold text-indigo-600">Selected (Pending Upload)</span>
              </div>
            ) : (settings as any).cached_seal_base64 || settings.seal_image_path ? (
              <div className="text-center">
                <img
                  src={(settings as any).cached_seal_base64 || api.getSealImageUrl()}
                  alt="Authorized Seal"
                  className="max-h-28 max-w-44 object-contain mx-auto mb-2 mix-blend-multiply"
                />
                <span className="text-[11px] font-semibold text-emerald-700">Active Authorized Seal</span>
              </div>
            ) : (
              <div className="text-center text-slate-400">
                <Image className="w-10 h-10 mx-auto mb-2 opacity-50" />
                <span className="text-xs font-medium">No seal uploaded yet</span>
              </div>
            )}
          </div>

          {/* Upload Controls (7 cols) */}
          <div className="md:col-span-7 space-y-3">
            <input
              type="file"
              ref={fileInputRef}
              onChange={handleFileChange}
              accept="image/png,image/jpeg,image/jpg,image/webp"
              className="hidden"
            />

            <div className="flex flex-wrap gap-2.5">
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="flex items-center gap-2 px-4 py-2.5 rounded-xl border border-slate-300 hover:bg-slate-50 text-slate-700 font-semibold text-xs shadow-xs transition-all"
              >
                <Upload className="w-4 h-4 text-indigo-600" />
                {settings.seal_image_path ? 'Choose Replacement Seal' : 'Select Seal File (PNG/JPEG)'}
              </button>

              {sealFile && (
                <button
                  type="button"
                  disabled={isUploadingSeal}
                  onClick={handleUploadSeal}
                  className="flex items-center gap-2 px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-semibold text-xs shadow-md shadow-emerald-200 transition-all active:scale-95"
                >
                  <Save className="w-4 h-4" />
                  {isUploadingSeal ? 'Uploading...' : 'Confirm & Save Seal'}
                </button>
              )}

              {settings.seal_image_path && (
                <button
                  type="button"
                  disabled={isUploadingSeal}
                  onClick={handleDeleteSeal}
                  className="flex items-center gap-1.5 px-3.5 py-2.5 rounded-xl border border-rose-200 text-rose-600 hover:bg-rose-50 font-semibold text-xs transition-colors"
                >
                  <Trash2 className="w-4 h-4" /> Remove Seal
                </button>
              )}
            </div>

            <div className="text-[11px] text-slate-500 space-y-1 pt-1">
              <p>• Supported formats: PNG, JPG/JPEG, WebP (under 5MB).</p>
              <p>• Seal automatically retains correct aspect ratio inside the designated A4 print area.</p>
              <p>• Automatically cached locally for offline bill printing.</p>
            </div>
          </div>
        </div>
      </div>

      {/* Section 4: Universal Thermal Receipt Printer */}
      <div className="bg-white rounded-2xl border border-slate-200 p-5 sm:p-6 shadow-xs space-y-4">
        <div className="border-b border-slate-100 pb-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="font-bold text-base text-slate-900 flex items-center gap-2">
              <Printer className="w-4 h-4 text-blue-600" /> Thermal Receipt Printer (ESC/POS)
            </h3>
            <p className="text-[11px] text-slate-500 mt-0.5">
              Platform: <span className="font-semibold uppercase">{printerManager.getPlatform()}</span>
              {printerConfig.defaultDeviceName ? ` • Default: ${printerConfig.defaultDeviceName}` : ''}
            </p>
          </div>
          <span
            className={`px-2.5 py-0.5 rounded-full text-[11px] font-bold ${
              printerStatus.connected
                ? 'bg-emerald-100 text-emerald-800'
                : 'bg-slate-100 text-slate-600'
            }`}
          >
            {printerStatus.connected ? `Connected: ${printerStatus.deviceName}` : 'Disconnected'}
          </span>
        </div>

        {printerError && (
          <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs flex items-start gap-2">
            <AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5" />
            <span>{printerError}</span>
          </div>
        )}
        {printerSuccess && (
          <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs flex items-start gap-2">
            <CheckCircle2 className="w-4 h-4 flex-shrink-0 mt-0.5 text-emerald-600" />
            <span>{printerSuccess}</span>
          </div>
        )}

        {/* Supported Connection Types for Current Platform */}
        <div>
          <label className="block text-xs font-semibold text-slate-700 mb-1.5">
            Connection Type (Supported on this device)
          </label>
          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-2">
            {supportedAdapters.map((adapter) => {
              const active = printerConfig.connectionType === adapter.type;
              const Icon =
                adapter.type === 'usb'
                  ? Usb
                  : adapter.type === 'network'
                  ? Globe
                  : Bluetooth;
              return (
                <button
                  key={adapter.type}
                  type="button"
                  onClick={() => handleSelectConnectionType(adapter.type)}
                  className={`flex items-center gap-2 px-3 py-2.5 rounded-xl text-xs font-semibold border transition-colors ${
                    active
                      ? 'bg-indigo-600 text-white border-indigo-600 shadow-xs'
                      : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                  }`}
                >
                  <Icon className="w-4 h-4 flex-shrink-0" />
                  <span className="truncate">{adapter.label}</span>
                </button>
              );
            })}
          </div>
          {supportedAdapters.length === 0 && (
            <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-800 mt-2">
              Direct thermal printing is unavailable in this browser. Use Chrome/Edge (WebUSB), the Desktop App, or the Android APK. A4/PDF printing remains available.
            </div>
          )}
        </div>

        {/* Network IP/Port Config */}
        {printerConfig.connectionType === 'network' && (
          <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="sm:col-span-2">
                <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                  Printer IP Address (LAN / Wi-Fi)
                </label>
                <input
                  type="text"
                  value={printerConfig.networkIp}
                  onChange={(e) => setPrinterConfig({ ...printerConfig, networkIp: e.target.value })}
                  placeholder="e.g. 192.168.1.100"
                  className="w-full px-3 py-2 rounded-xl border border-slate-200 text-xs font-mono bg-white focus:ring-2 focus:ring-indigo-500 focus:outline-none"
                />
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                  TCP Port (Default 9100)
                </label>
                <input
                  type="number"
                  value={printerConfig.networkPort}
                  onChange={(e) => setPrinterConfig({ ...printerConfig, networkPort: Number(e.target.value) || 9100 })}
                  className="w-full px-3 py-2 rounded-xl border border-slate-200 text-xs font-mono bg-white focus:ring-2 focus:ring-indigo-500 focus:outline-none"
                />
              </div>
            </div>
            <div className="flex justify-end">
              <button
                type="button"
                disabled={isConnectingPrinter}
                onClick={handleConnectNetworkPrinter}
                className="flex items-center gap-1.5 px-4 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold"
              >
                <Wifi className="w-3.5 h-3.5" />
                {isConnectingPrinter ? 'Validating...' : 'Validate & Connect'}
              </button>
            </div>
          </div>
        )}

        {/* Paper Width & Actions */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 items-center">
          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1.5">
              Thermal Paper Width
            </label>
            <div className="flex gap-2">
              {([58, 80] as ReceiptWidthMm[]).map((w) => (
                <button
                  key={w}
                  type="button"
                  onClick={() => handleReceiptWidthChange(w)}
                  className={`flex-1 py-2 px-3 rounded-xl text-xs font-bold border transition-colors ${
                    printerConfig.paperWidthMm === w
                      ? 'bg-indigo-600 text-white border-indigo-600'
                      : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                  }`}
                >
                  {w}mm ({w === 80 ? '48 cols' : '32 cols'})
                </button>
              ))}
            </div>
          </div>

          <div className="flex flex-wrap gap-2 sm:justify-end pt-2 sm:pt-5">
            {printerConfig.connectionType !== 'network' && (
              <button
                type="button"
                disabled={isScanningPrinters}
                onClick={handleScanPrinters}
                className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold shadow-xs active:scale-95"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isScanningPrinters ? 'animate-spin' : ''}`} />
                {isScanningPrinters ? 'Searching...' : 'Search Printers'}
              </button>
            )}

            {(printerConfig.defaultDeviceId || (printerConfig.connectionType === 'network' && printerConfig.networkIp)) && !printerStatus.connected && (
              <button
                type="button"
                disabled={isConnectingPrinter}
                onClick={handleReconnectPrinter}
                className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-indigo-200 bg-indigo-50 text-indigo-700 text-xs font-semibold"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isConnectingPrinter ? 'animate-spin' : ''}`} />
                Reconnect
              </button>
            )}

            {(printerStatus.connected || (printerConfig.connectionType === 'network' && printerConfig.networkIp)) && (
              <button
                type="button"
                disabled={isPrintingTest}
                onClick={handleTestPrint}
                className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold shadow-xs"
              >
                <Printer className="w-3.5 h-3.5" />
                {isPrintingTest ? 'Printing...' : 'Print Sample Receipt'}
              </button>
            )}

            {printerStatus.connected && (
              <button
                type="button"
                onClick={handleDisconnectPrinter}
                className="px-3.5 py-2 rounded-xl border border-rose-200 text-rose-600 hover:bg-rose-50 text-xs font-semibold"
              >
                Disconnect
              </button>
            )}
          </div>
        </div>

        {/* Discovered Devices List */}
        {discoveredPrinters.length > 0 && (
          <div className="border border-slate-200 rounded-xl divide-y divide-slate-100 overflow-hidden">
            {discoveredPrinters.map((dev) => {
              const isCurrent = printerStatus.connected && printerStatus.deviceId === dev.id;
              return (
                <div key={dev.id} className="p-3 flex items-center justify-between gap-2 bg-slate-50/50">
                  <div className="min-w-0">
                    <p className="font-bold text-xs text-slate-900 truncate">{dev.name}</p>
                    <p className="text-[11px] text-slate-500 font-mono truncate">
                      {dev.details || dev.id}
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={isConnectingPrinter || isCurrent}
                    onClick={() => handleConnectPrinter(dev)}
                    className={`px-3 py-1.5 rounded-lg text-xs font-semibold flex-shrink-0 ${
                      isCurrent
                        ? 'bg-emerald-100 text-emerald-700'
                        : 'bg-slate-900 text-white hover:bg-slate-800'
                    }`}
                  >
                    {isCurrent ? 'Connected' : isConnectingPrinter ? 'Connecting...' : 'Connect & Set Default'}
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Section 5: Cloud Backend Server URL (For Mobile APK & Multi-Device Sync) */}
      <div className="bg-white rounded-2xl border border-slate-200 p-5 sm:p-6 shadow-xs space-y-4">
        <div className="border-b border-slate-100 pb-3">
          <h3 className="font-bold text-base text-slate-900 flex items-center gap-2">
            <Server className="w-4 h-4 text-indigo-600" /> Backend Server &amp; Database Sync
          </h3>
        </div>
        <p className="text-xs text-slate-600 leading-relaxed">
          Configure your FastAPI + Supabase backend URL to synchronize bills, products, and stock across devices. Leave default if using standalone offline mode on this phone.
        </p>
        <div className="flex flex-col sm:flex-row gap-2.5">
          <input
            type="url"
            value={serverUrl}
            onChange={(e) => setServerUrl(e.target.value)}
            placeholder="https://your-api.onrender.com/api"
            className="flex-1 px-3.5 py-2.5 rounded-xl border border-slate-200 text-xs font-mono focus:ring-2 focus:ring-indigo-500 focus:outline-none"
          />
          <button
            type="button"
            disabled={isTestingServer}
            onClick={handleSaveAndTestServer}
            className="flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-semibold text-xs transition-all active:scale-95"
          >
            <Wifi className="w-4 h-4" />
            {isTestingServer ? 'Connecting...' : 'Save & Test Sync'}
          </button>
        </div>
      </div>

      {/* Section 5: Account & Security */}
      {user && (
        <div className="bg-white rounded-2xl border border-slate-200 p-5 sm:p-6 shadow-xs space-y-4">
          <div className="border-b border-slate-100 pb-3 flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-bold text-base text-slate-900 flex items-center gap-2">
              <UserCheck className="w-4 h-4 text-emerald-600" /> Account &amp; Security
            </h3>
            {onLogout && (
              <button
                type="button"
                onClick={onLogout}
                className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-rose-200 text-rose-600 hover:bg-rose-50 font-semibold text-xs transition-colors"
              >
                <LogOut className="w-3.5 h-3.5" /> Sign Out
              </button>
            )}
          </div>

          <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200/80 flex flex-wrap items-center justify-between gap-2 text-xs">
            <div>
              <span className="font-bold text-slate-900">{user.full_name}</span>
              <span className="text-slate-500 ml-2 font-mono">@{user.username}</span>
            </div>
            <span className="px-2.5 py-0.5 rounded-full bg-indigo-100 text-indigo-700 font-semibold text-[11px] uppercase">
              {user.role}
            </span>
          </div>

          <form onSubmit={handleChangePassword} className="space-y-3 pt-1">
            <h4 className="text-xs font-bold text-slate-700 flex items-center gap-1.5">
              <Lock className="w-3.5 h-3.5 text-slate-500" /> Change Password
            </h4>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <input
                type="password"
                required
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
                placeholder="Current password"
                className="px-3.5 py-2 rounded-xl border border-slate-200 text-xs focus:ring-2 focus:ring-indigo-500 focus:outline-none"
              />
              <input
                type="password"
                required
                minLength={6}
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                placeholder="New password (min 6)"
                className="px-3.5 py-2 rounded-xl border border-slate-200 text-xs focus:ring-2 focus:ring-indigo-500 focus:outline-none"
              />
              <input
                type="password"
                required
                minLength={6}
                value={confirmNewPassword}
                onChange={(e) => setConfirmNewPassword(e.target.value)}
                placeholder="Confirm new password"
                className="px-3.5 py-2 rounded-xl border border-slate-200 text-xs focus:ring-2 focus:ring-indigo-500 focus:outline-none"
              />
            </div>
            <div className="flex justify-end">
              <button
                type="submit"
                disabled={isUpdatingPassword}
                className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-semibold text-xs shadow-sm active:scale-95 transition-all"
              >
                {isUpdatingPassword ? 'Updating...' : 'Update Password'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
