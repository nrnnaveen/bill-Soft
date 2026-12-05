package com.shopbilling.app;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.PendingIntent;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothGatt;
import android.bluetooth.BluetoothGattCallback;
import android.bluetooth.BluetoothGattCharacteristic;
import android.bluetooth.BluetoothGattService;
import android.bluetooth.BluetoothManager;
import android.bluetooth.BluetoothProfile;
import android.bluetooth.BluetoothSocket;
import android.bluetooth.le.BluetoothLeScanner;
import android.bluetooth.le.ScanCallback;
import android.bluetooth.le.ScanResult;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.hardware.usb.UsbConstants;
import android.hardware.usb.UsbDevice;
import android.hardware.usb.UsbDeviceConnection;
import android.hardware.usb.UsbEndpoint;
import android.hardware.usb.UsbInterface;
import android.hardware.usb.UsbManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;

import androidx.core.content.ContextCompat;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import java.io.IOException;
import java.io.OutputStream;
import java.lang.reflect.Method;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

@CapacitorPlugin(
    name = "BluetoothPrinter",
    permissions = {
        @Permission(
            alias = "bluetooth_scan",
            strings = { Manifest.permission.BLUETOOTH_SCAN }
        ),
        @Permission(
            alias = "bluetooth_connect",
            strings = { Manifest.permission.BLUETOOTH_CONNECT }
        ),
        @Permission(
            alias = "location",
            strings = { Manifest.permission.ACCESS_FINE_LOCATION }
        )
    }
)
public class BluetoothPrinterPlugin extends Plugin {
    private static final UUID SPP_UUID = UUID.fromString("00001101-0000-1000-8000-00805F9B34FB");
    private static final long SCAN_TIMEOUT_MS = 8000L;
    private static final long BLE_SCAN_TIMEOUT_MS = 6000L;
    private static final String ACTION_USB_PERMISSION = "com.shopbilling.app.USB_PERMISSION";

    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    // Bluetooth Classic SPP state
    private BluetoothSocket bluetoothSocket;
    private OutputStream outputStream;
    private String connectedAddress = null;
    private String connectedName = null;
    private BroadcastReceiver discoveryReceiver;
    private boolean isScanning = false;

    // BLE GATT state
    private BluetoothGatt bluetoothGatt;
    private BluetoothGattCharacteristic bleWriteChar;
    private String bleConnectedAddress = null;
    private String bleConnectedName = null;
    private boolean isBleScanning = false;
    private ScanCallback bleScanCallback;
    private final Object bleWriteLock = new Object();
    private CountDownLatch bleWriteLatch;
    private boolean bleWriteSuccess = false;

    // USB OTG state
    private UsbDeviceConnection usbConnection;
    private UsbInterface usbInterface;
    private UsbEndpoint usbOutEndpoint;
    private Integer usbDeviceId = null;
    private String usbDeviceName = null;
    private BroadcastReceiver usbPermissionReceiver;

    private BluetoothAdapter getAdapter() {
        BluetoothManager manager = (BluetoothManager) getContext().getSystemService(Context.BLUETOOTH_SERVICE);
        return manager != null ? manager.getAdapter() : BluetoothAdapter.getDefaultAdapter();
    }

    private boolean hasBluetoothPermissions() {
        Context ctx = getContext();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            return ContextCompat.checkSelfPermission(ctx, Manifest.permission.BLUETOOTH_CONNECT) == PackageManager.PERMISSION_GRANTED
                && ContextCompat.checkSelfPermission(ctx, Manifest.permission.BLUETOOTH_SCAN) == PackageManager.PERMISSION_GRANTED;
        }
        return ContextCompat.checkSelfPermission(ctx, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED;
    }

    @PluginMethod
    public void isBluetoothEnabled(PluginCall call) {
        BluetoothAdapter adapter = getAdapter();
        JSObject ret = new JSObject();
        ret.put("available", adapter != null);
        ret.put("enabled", adapter != null && adapter.isEnabled());
        call.resolve(ret);
    }

    @PluginMethod
    public void ensurePermissions(PluginCall call) {
        if (hasBluetoothPermissions()) {
            JSObject ret = new JSObject();
            ret.put("granted", true);
            call.resolve(ret);
            return;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            requestPermissionForAliases(new String[]{"bluetooth_connect", "bluetooth_scan"}, call, "bluetoothPermsCallback");
        } else {
            requestPermissionForAlias("location", call, "bluetoothPermsCallback");
        }
    }

    @PermissionCallback
    private void bluetoothPermsCallback(PluginCall call) {
        boolean granted = hasBluetoothPermissions();
        if (!granted) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                granted = getPermissionState("bluetooth_connect") == PermissionState.GRANTED
                    && getPermissionState("bluetooth_scan") == PermissionState.GRANTED;
            } else {
                granted = getPermissionState("location") == PermissionState.GRANTED;
            }
        }
        JSObject ret = new JSObject();
        ret.put("granted", granted);
        if (!granted) {
            call.reject("Permission required: Please allow Bluetooth / Nearby Devices in Android Settings.");
        } else {
            call.resolve(ret);
        }
    }

    // ==================== BLUETOOTH CLASSIC (SPP / RFCOMM) ====================

    @SuppressLint("MissingPermission")
    @PluginMethod
    public void getPairedDevices(PluginCall call) {
        BluetoothAdapter adapter = getAdapter();
        if (adapter == null) {
            call.reject("Bluetooth hardware is not available on this device.");
            return;
        }
        if (!hasBluetoothPermissions()) {
            call.reject("Permission required: Bluetooth permissions not granted.");
            return;
        }
        if (!adapter.isEnabled()) {
            call.reject("Bluetooth is turned off. Please enable Bluetooth.");
            return;
        }

        JSArray list = new JSArray();
        Set<BluetoothDevice> bonded = adapter.getBondedDevices();
        if (bonded != null) {
            for (BluetoothDevice device : bonded) {
                JSObject obj = new JSObject();
                obj.put("name", device.getName() != null ? device.getName() : "Unknown Printer");
                obj.put("address", device.getAddress());
                obj.put("bonded", true);
                list.put(obj);
            }
        }
        JSObject ret = new JSObject();
        ret.put("devices", list);
        call.resolve(ret);
    }

    @SuppressLint("MissingPermission")
    @PluginMethod
    public void scanDevices(PluginCall call) {
        BluetoothAdapter adapter = getAdapter();
        if (adapter == null) {
            call.reject("Bluetooth hardware is not available on this device.");
            return;
        }
        if (!hasBluetoothPermissions()) {
            call.reject("Permission required: Bluetooth permissions not granted.");
            return;
        }
        if (!adapter.isEnabled()) {
            call.reject("Bluetooth is turned off. Please enable Bluetooth.");
            return;
        }

        stopDiscoveryReceiver();
        final Map<String, JSObject> foundMap = new LinkedHashMap<>();

        Set<BluetoothDevice> bonded = adapter.getBondedDevices();
        if (bonded != null) {
            for (BluetoothDevice d : bonded) {
                JSObject obj = new JSObject();
                obj.put("name", d.getName() != null ? d.getName() : "Paired Printer");
                obj.put("address", d.getAddress());
                obj.put("bonded", true);
                foundMap.put(d.getAddress(), obj);
            }
        }

        isScanning = true;
        discoveryReceiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context context, Intent intent) {
                String action = intent.getAction();
                if (BluetoothDevice.ACTION_FOUND.equals(action)) {
                    BluetoothDevice device = intent.getParcelableExtra(BluetoothDevice.EXTRA_DEVICE);
                    if (device != null && device.getAddress() != null) {
                        JSObject obj = new JSObject();
                        obj.put("name", device.getName() != null ? device.getName() : "Bluetooth Device");
                        obj.put("address", device.getAddress());
                        obj.put("bonded", device.getBondState() == BluetoothDevice.BOND_BONDED);
                        foundMap.put(device.getAddress(), obj);
                    }
                } else if (BluetoothAdapter.ACTION_DISCOVERY_FINISHED.equals(action)) {
                    finishScan(call, foundMap);
                }
            }
        };

        IntentFilter filter = new IntentFilter();
        filter.addAction(BluetoothDevice.ACTION_FOUND);
        filter.addAction(BluetoothAdapter.ACTION_DISCOVERY_FINISHED);
        getContext().registerReceiver(discoveryReceiver, filter);

        if (adapter.isDiscovering()) {
            adapter.cancelDiscovery();
        }
        adapter.startDiscovery();

        mainHandler.postDelayed(() -> {
            if (isScanning) {
                finishScan(call, foundMap);
            }
        }, SCAN_TIMEOUT_MS);
    }

    @SuppressLint("MissingPermission")
    private void finishScan(PluginCall call, Map<String, JSObject> foundMap) {
        if (!isScanning) return;
        isScanning = false;
        BluetoothAdapter adapter = getAdapter();
        if (adapter != null && hasBluetoothPermissions() && adapter.isDiscovering()) {
            adapter.cancelDiscovery();
        }
        stopDiscoveryReceiver();

        JSArray list = new JSArray();
        for (JSObject obj : foundMap.values()) {
            list.put(obj);
        }
        JSObject ret = new JSObject();
        ret.put("devices", list);
        call.resolve(ret);
    }

    private void stopDiscoveryReceiver() {
        if (discoveryReceiver != null) {
            try {
                getContext().unregisterReceiver(discoveryReceiver);
            } catch (IllegalArgumentException ignored) {
            }
            discoveryReceiver = null;
        }
    }

    @SuppressLint("MissingPermission")
    @PluginMethod
    public void connect(PluginCall call) {
        String address = call.getString("address");
        if (address == null || address.trim().isEmpty()) {
            call.reject("Printer Bluetooth address is required.");
            return;
        }
        BluetoothAdapter adapter = getAdapter();
        if (adapter == null || !adapter.isEnabled()) {
            call.reject("Bluetooth is not enabled.");
            return;
        }
        if (!hasBluetoothPermissions()) {
            call.reject("Permission required: Bluetooth permissions not granted.");
            return;
        }

        executor.execute(() -> {
            closeSocketQuietly();
            try {
                if (adapter.isDiscovering()) {
                    adapter.cancelDiscovery();
                }
                BluetoothDevice device = adapter.getRemoteDevice(address.trim());
                BluetoothSocket socket = null;
                try {
                    socket = device.createRfcommSocketToServiceRecord(SPP_UUID);
                    socket.connect();
                } catch (IOException primaryEx) {
                    closeQuietly(socket);
                    Method m = device.getClass().getMethod("createRfcommSocket", int.class);
                    socket = (BluetoothSocket) m.invoke(device, 1);
                    socket.connect();
                }

                bluetoothSocket = socket;
                outputStream = socket.getOutputStream();
                connectedAddress = device.getAddress();
                connectedName = device.getName() != null ? device.getName() : address;

                JSObject ret = new JSObject();
                ret.put("connected", true);
                ret.put("deviceName", connectedName);
                ret.put("deviceAddress", connectedAddress);
                call.resolve(ret);
            } catch (Exception e) {
                closeSocketQuietly();
                call.reject("Printer is unavailable: " + e.getMessage());
            }
        });
    }

    @PluginMethod
    public void disconnect(PluginCall call) {
        executor.execute(() -> {
            closeSocketQuietly();
            JSObject ret = new JSObject();
            ret.put("connected", false);
            call.resolve(ret);
        });
    }

    @PluginMethod
    public void getStatus(PluginCall call) {
        boolean isConnected = bluetoothSocket != null && bluetoothSocket.isConnected() && outputStream != null;
        JSObject ret = new JSObject();
        ret.put("connected", isConnected);
        ret.put("deviceName", isConnected ? connectedName : null);
        ret.put("deviceAddress", isConnected ? connectedAddress : null);
        call.resolve(ret);
    }

    @PluginMethod
    public void printRaw(PluginCall call) {
        String dataBase64 = call.getString("dataBase64");
        if (dataBase64 == null || dataBase64.isEmpty()) {
            call.reject("No receipt data provided to print.");
            return;
        }
        final byte[] bytes;
        try {
            bytes = Base64.decode(dataBase64, Base64.DEFAULT);
        } catch (IllegalArgumentException e) {
            call.reject("Invalid Base64 print payload.");
            return;
        }

        executor.execute(() -> {
            if (bluetoothSocket == null || !bluetoothSocket.isConnected() || outputStream == null) {
                call.reject("Printer disconnected. Please connect your Bluetooth printer first.");
                return;
            }
            try {
                int chunkSize = 1024;
                for (int offset = 0; offset < bytes.length; offset += chunkSize) {
                    int len = Math.min(chunkSize, bytes.length - offset);
                    outputStream.write(bytes, offset, len);
                    outputStream.flush();
                }
                JSObject ret = new JSObject();
                ret.put("printed", true);
                ret.put("bytesWritten", bytes.length);
                call.resolve(ret);
            } catch (IOException e) {
                closeSocketQuietly();
                JSObject evt = new JSObject();
                evt.put("reason", e.getMessage());
                notifyListeners("printerDisconnected", evt);
                call.reject("Printing failed (printer disconnected or out of range): " + e.getMessage());
            }
        });
    }

    // ==================== BLUETOOTH LOW ENERGY (BLE GATT) ====================

    @SuppressLint("MissingPermission")
    @PluginMethod
    public void scanBleDevices(PluginCall call) {
        BluetoothAdapter adapter = getAdapter();
        if (adapter == null || !adapter.isEnabled()) {
            call.reject("Bluetooth is not enabled.");
            return;
        }
        if (!hasBluetoothPermissions()) {
            call.reject("Permission required: Bluetooth permissions not granted.");
            return;
        }
        BluetoothLeScanner scanner = adapter.getBluetoothLeScanner();
        if (scanner == null) {
            call.reject("BLE hardware scanner is not available on this device.");
            return;
        }

        stopBleScanQuietly();
        final Map<String, JSObject> foundMap = new LinkedHashMap<>();
        isBleScanning = true;

        bleScanCallback = new ScanCallback() {
            @Override
            public void onScanResult(int callbackType, ScanResult result) {
                BluetoothDevice d = result.getDevice();
                if (d != null && d.getAddress() != null) {
                    String name = d.getName();
                    if (name == null && result.getScanRecord() != null) {
                        name = result.getScanRecord().getDeviceName();
                    }
                    JSObject obj = new JSObject();
                    obj.put("name", name != null ? name : "BLE Device");
                    obj.put("address", d.getAddress());
                    obj.put("bonded", d.getBondState() == BluetoothDevice.BOND_BONDED);
                    foundMap.put(d.getAddress(), obj);
                }
            }

            @Override
            public void onScanFailed(int errorCode) {
                isBleScanning = false;
                call.reject("BLE scan failed (code " + errorCode + ").");
            }
        };

        scanner.startScan(bleScanCallback);
        mainHandler.postDelayed(() -> {
            if (isBleScanning) {
                isBleScanning = false;
                stopBleScanQuietly();
                JSArray list = new JSArray();
                for (JSObject obj : foundMap.values()) {
                    list.put(obj);
                }
                JSObject ret = new JSObject();
                ret.put("devices", list);
                call.resolve(ret);
            }
        }, BLE_SCAN_TIMEOUT_MS);
    }

    @SuppressLint("MissingPermission")
    private void stopBleScanQuietly() {
        if (bleScanCallback != null) {
            try {
                BluetoothAdapter adapter = getAdapter();
                if (adapter != null && hasBluetoothPermissions() && adapter.getBluetoothLeScanner() != null) {
                    adapter.getBluetoothLeScanner().stopScan(bleScanCallback);
                }
            } catch (Exception ignored) {
            }
            bleScanCallback = null;
        }
    }

    @SuppressLint("MissingPermission")
    @PluginMethod
    public void connectBle(PluginCall call) {
        String address = call.getString("address");
        if (address == null || address.trim().isEmpty()) {
            call.reject("BLE printer address is required.");
            return;
        }
        BluetoothAdapter adapter = getAdapter();
        if (adapter == null || !adapter.isEnabled()) {
            call.reject("Bluetooth is not enabled.");
            return;
        }
        if (!hasBluetoothPermissions()) {
            call.reject("Permission required: Bluetooth permissions not granted.");
            return;
        }

        closeBleQuietly();
        BluetoothDevice device = adapter.getRemoteDevice(address.trim());
        final boolean[] resolved = {false};

        BluetoothGattCallback gattCallback = new BluetoothGattCallback() {
            @Override
            public void onConnectionStateChange(BluetoothGatt gatt, int status, int newState) {
                if (newState == BluetoothProfile.STATE_CONNECTED) {
                    gatt.discoverServices();
                } else if (newState == BluetoothProfile.STATE_DISCONNECTED) {
                    closeBleQuietly();
                    if (!resolved[0]) {
                        resolved[0] = true;
                        call.reject("BLE printer disconnected during handshake.");
                    }
                }
            }

            @Override
            public void onServicesDiscovered(BluetoothGatt gatt, int status) {
                if (status != BluetoothGatt.GATT_SUCCESS) {
                    closeBleQuietly();
                    if (!resolved[0]) {
                        resolved[0] = true;
                        call.reject("BLE service discovery failed.");
                    }
                    return;
                }
                BluetoothGattCharacteristic foundChar = findEscPosBleCharacteristic(gatt.getServices());
                if (foundChar == null) {
                    closeBleQuietly();
                    if (!resolved[0]) {
                        resolved[0] = true;
                        call.reject("Incompatible BLE printer: no writable ESC/POS GATT characteristic found.");
                    }
                    return;
                }
                bleWriteChar = foundChar;
                bleConnectedAddress = device.getAddress();
                bleConnectedName = device.getName() != null ? device.getName() : device.getAddress();
                if (!resolved[0]) {
                    resolved[0] = true;
                    JSObject ret = new JSObject();
                    ret.put("connected", true);
                    ret.put("deviceName", bleConnectedName);
                    ret.put("deviceAddress", bleConnectedAddress);
                    call.resolve(ret);
                }
            }

            @Override
            public void onCharacteristicWrite(BluetoothGatt gatt, BluetoothGattCharacteristic characteristic, int status) {
                bleWriteSuccess = (status == BluetoothGatt.GATT_SUCCESS);
                if (bleWriteLatch != null) {
                    bleWriteLatch.countDown();
                }
            }
        };

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            bluetoothGatt = device.connectGatt(getContext(), false, gattCallback, BluetoothDevice.TRANSPORT_LE);
        } else {
            bluetoothGatt = device.connectGatt(getContext(), false, gattCallback);
        }

        mainHandler.postDelayed(() -> {
            if (!resolved[0]) {
                resolved[0] = true;
                closeBleQuietly();
                call.reject("BLE printer connection timed out.");
            }
        }, 10000L);
    }

    private BluetoothGattCharacteristic findEscPosBleCharacteristic(List<BluetoothGattService> services) {
        if (services == null) return null;
        // Prefer known thermal printer GATT characteristic UUIDs first
        List<String> preferredPrefixes = Arrays.asList("0000ff02", "49535343-8841", "bef8d6c9", "e7810a71");
        BluetoothGattCharacteristic fallback = null;
        for (BluetoothGattService svc : services) {
            for (BluetoothGattCharacteristic ch : svc.getCharacteristics()) {
                int props = ch.getProperties();
                boolean writable = (props & BluetoothGattCharacteristic.PROPERTY_WRITE) != 0
                    || (props & BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE) != 0;
                if (!writable) continue;
                String uuid = ch.getUuid().toString().toLowerCase();
                for (String pref : preferredPrefixes) {
                    if (uuid.startsWith(pref)) return ch;
                }
                if (fallback == null) fallback = ch;
            }
        }
        return fallback;
    }

    @PluginMethod
    public void disconnectBle(PluginCall call) {
        closeBleQuietly();
        JSObject ret = new JSObject();
        ret.put("connected", false);
        call.resolve(ret);
    }

    @PluginMethod
    public void getBleStatus(PluginCall call) {
        boolean ok = bluetoothGatt != null && bleWriteChar != null && bleConnectedAddress != null;
        JSObject ret = new JSObject();
        ret.put("connected", ok);
        ret.put("deviceName", ok ? bleConnectedName : null);
        ret.put("deviceAddress", ok ? bleConnectedAddress : null);
        call.resolve(ret);
    }

    @SuppressLint("MissingPermission")
    @PluginMethod
    public void printRawBle(PluginCall call) {
        String dataBase64 = call.getString("dataBase64");
        if (dataBase64 == null || dataBase64.isEmpty()) {
            call.reject("No receipt data provided to print.");
            return;
        }
        final byte[] bytes;
        try {
            bytes = Base64.decode(dataBase64, Base64.DEFAULT);
        } catch (IllegalArgumentException e) {
            call.reject("Invalid Base64 print payload.");
            return;
        }

        executor.execute(() -> {
            if (bluetoothGatt == null || bleWriteChar == null || !hasBluetoothPermissions()) {
                call.reject("BLE printer is not connected.");
                return;
            }
            synchronized (bleWriteLock) {
                int chunkSize = 20;
                for (int offset = 0; offset < bytes.length; offset += chunkSize) {
                    int len = Math.min(chunkSize, bytes.length - offset);
                    byte[] chunk = Arrays.copyOfRange(bytes, offset, offset + len);
                    bleWriteLatch = new CountDownLatch(1);
                    bleWriteSuccess = false;
                    bleWriteChar.setValue(chunk);
                    boolean started = bluetoothGatt.writeCharacteristic(bleWriteChar);
                    if (!started) {
                        call.reject("BLE writeCharacteristic failed.");
                        return;
                    }
                    try {
                        boolean finished = bleWriteLatch.await(3, TimeUnit.SECONDS);
                        if (!finished || !bleWriteSuccess) {
                            call.reject("BLE print chunk failed or timed out.");
                            return;
                        }
                    } catch (InterruptedException e) {
                        call.reject("BLE print interrupted.");
                        return;
                    }
                }
                JSObject ret = new JSObject();
                ret.put("printed", true);
                ret.put("bytesWritten", bytes.length);
                call.resolve(ret);
            }
        });
    }

    @SuppressLint("MissingPermission")
    private void closeBleQuietly() {
        if (bluetoothGatt != null) {
            try {
                if (hasBluetoothPermissions()) {
                    bluetoothGatt.disconnect();
                    bluetoothGatt.close();
                }
            } catch (Exception ignored) {
            }
            bluetoothGatt = null;
        }
        bleWriteChar = null;
        bleConnectedAddress = null;
        bleConnectedName = null;
    }

    // ==================== USB OTG (Android UsbManager) ====================

    @PluginMethod
    public void getUsbDevices(PluginCall call) {
        UsbManager usbManager = (UsbManager) getContext().getSystemService(Context.USB_SERVICE);
        if (usbManager == null) {
            call.reject("USB host service is unavailable on this device.");
            return;
        }
        JSArray list = new JSArray();
        for (UsbDevice dev : usbManager.getDeviceList().values()) {
            boolean isPrinter = false;
            for (int i = 0; i < dev.getInterfaceCount(); i++) {
                if (dev.getInterface(i).getInterfaceClass() == UsbConstants.USB_CLASS_PRINTER) {
                    isPrinter = true;
                    break;
                }
            }
            JSObject obj = new JSObject();
            obj.put("deviceId", dev.getDeviceId());
            obj.put("vendorId", dev.getVendorId());
            obj.put("productId", dev.getProductId());
            String label = dev.getProductName() != null ? dev.getProductName() : ("USB Device " + dev.getVendorId() + ":" + dev.getProductId());
            obj.put("name", label);
            obj.put("isPrinterClass", isPrinter);
            obj.put("hasPermission", usbManager.hasPermission(dev));
            list.put(obj);
        }
        JSObject ret = new JSObject();
        ret.put("devices", list);
        call.resolve(ret);
    }

    @PluginMethod
    public void connectUsb(PluginCall call) {
        Integer targetId = call.getInt("deviceId");
        if (targetId == null) {
            call.reject("USB deviceId is required.");
            return;
        }
        UsbManager usbManager = (UsbManager) getContext().getSystemService(Context.USB_SERVICE);
        if (usbManager == null) {
            call.reject("USB host service is unavailable.");
            return;
        }

        UsbDevice target = null;
        for (UsbDevice dev : usbManager.getDeviceList().values()) {
            if (dev.getDeviceId() == targetId) {
                target = dev;
                break;
            }
        }
        if (target == null) {
            call.reject("Printer not found: USB device disconnected.");
            return;
        }

        if (!usbManager.hasPermission(target)) {
            requestUsbPermissionAndConnect(usbManager, target, call);
            return;
        }

        openUsbDevice(usbManager, target, call);
    }

    private void requestUsbPermissionAndConnect(UsbManager usbManager, UsbDevice device, PluginCall call) {
        stopUsbReceiverQuietly();
        usbPermissionReceiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context context, Intent intent) {
                if (ACTION_USB_PERMISSION.equals(intent.getAction())) {
                    stopUsbReceiverQuietly();
                    boolean granted = intent.getBooleanExtra(UsbManager.EXTRA_PERMISSION_GRANTED, false);
                    if (!granted) {
                        call.reject("Permission required: USB permission denied.");
                    } else {
                        openUsbDevice(usbManager, device, call);
                    }
                }
            }
        };
        IntentFilter filter = new IntentFilter(ACTION_USB_PERMISSION);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            getContext().registerReceiver(usbPermissionReceiver, filter, Context.RECEIVER_NOT_EXPORTED);
        } else {
            getContext().registerReceiver(usbPermissionReceiver, filter);
        }

        int flags = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S ? PendingIntent.FLAG_MUTABLE : 0;
        PendingIntent pi = PendingIntent.getBroadcast(getContext(), 0, new Intent(ACTION_USB_PERMISSION), flags);
        usbManager.requestPermission(device, pi);
    }

    private void openUsbDevice(UsbManager usbManager, UsbDevice device, PluginCall call) {
        closeUsbQuietly();
        UsbInterface chosenIface = null;
        UsbEndpoint chosenOut = null;

        for (int i = 0; i < device.getInterfaceCount(); i++) {
            UsbInterface iface = device.getInterface(i);
            for (int j = 0; j < iface.getEndpointCount(); j++) {
                UsbEndpoint ep = iface.getEndpoint(j);
                if (ep.getType() == UsbConstants.USB_ENDPOINT_XFER_BULK && ep.getDirection() == UsbConstants.USB_DIR_OUT) {
                    chosenIface = iface;
                    chosenOut = ep;
                    if (iface.getInterfaceClass() == UsbConstants.USB_CLASS_PRINTER) break;
                }
            }
            if (chosenIface != null && chosenIface.getInterfaceClass() == UsbConstants.USB_CLASS_PRINTER) break;
        }

        if (chosenIface == null || chosenOut == null) {
            call.reject("Unsupported USB device: no bulk OUT printer endpoint found.");
            return;
        }

        UsbDeviceConnection conn = usbManager.openDevice(device);
        if (conn == null || !conn.claimInterface(chosenIface, true)) {
            if (conn != null) conn.close();
            call.reject("Printer is unavailable: failed to claim USB interface.");
            return;
        }

        usbConnection = conn;
        usbInterface = chosenIface;
        usbOutEndpoint = chosenOut;
        usbDeviceId = device.getDeviceId();
        usbDeviceName = device.getProductName() != null ? device.getProductName() : ("USB Printer " + device.getDeviceId());

        JSObject ret = new JSObject();
        ret.put("connected", true);
        ret.put("deviceName", usbDeviceName);
        ret.put("deviceId", usbDeviceId);
        call.resolve(ret);
    }

    @PluginMethod
    public void disconnectUsb(PluginCall call) {
        closeUsbQuietly();
        JSObject ret = new JSObject();
        ret.put("connected", false);
        call.resolve(ret);
    }

    @PluginMethod
    public void getUsbStatus(PluginCall call) {
        boolean ok = usbConnection != null && usbOutEndpoint != null;
        JSObject ret = new JSObject();
        ret.put("connected", ok);
        ret.put("deviceName", ok ? usbDeviceName : null);
        ret.put("deviceId", ok ? usbDeviceId : null);
        call.resolve(ret);
    }

    @PluginMethod
    public void printRawUsb(PluginCall call) {
        String dataBase64 = call.getString("dataBase64");
        if (dataBase64 == null || dataBase64.isEmpty()) {
            call.reject("No receipt data provided to print.");
            return;
        }
        final byte[] bytes;
        try {
            bytes = Base64.decode(dataBase64, Base64.DEFAULT);
        } catch (IllegalArgumentException e) {
            call.reject("Invalid Base64 print payload.");
            return;
        }

        executor.execute(() -> {
            if (usbConnection == null || usbOutEndpoint == null) {
                call.reject("USB printer is not connected.");
                return;
            }
            int chunkSize = 16384;
            for (int offset = 0; offset < bytes.length; offset += chunkSize) {
                int len = Math.min(chunkSize, bytes.length - offset);
                byte[] chunk = Arrays.copyOfRange(bytes, offset, offset + len);
                int transferred = usbConnection.bulkTransfer(usbOutEndpoint, chunk, len, 5000);
                if (transferred < 0) {
                    closeUsbQuietly();
                    call.reject("Printing failed: USB transfer error or printer disconnected.");
                    return;
                }
            }
            JSObject ret = new JSObject();
            ret.put("printed", true);
            ret.put("bytesWritten", bytes.length);
            call.resolve(ret);
        });
    }

    private void closeUsbQuietly() {
        if (usbConnection != null) {
            try {
                if (usbInterface != null) usbConnection.releaseInterface(usbInterface);
                usbConnection.close();
            } catch (Exception ignored) {
            }
            usbConnection = null;
        }
        usbInterface = null;
        usbOutEndpoint = null;
        usbDeviceId = null;
        usbDeviceName = null;
    }

    private void stopUsbReceiverQuietly() {
        if (usbPermissionReceiver != null) {
            try {
                getContext().unregisterReceiver(usbPermissionReceiver);
            } catch (IllegalArgumentException ignored) {
            }
            usbPermissionReceiver = null;
        }
    }

    // ==================== NETWORK TCP/IP ESC/POS (Wi-Fi / Ethernet) ====================

    @PluginMethod
    public void testNetworkPrinter(PluginCall call) {
        String ip = call.getString("ip");
        Integer port = call.getInt("port", 9100);
        if (ip == null || ip.trim().isEmpty()) {
            call.reject("Printer IP address is required.");
            return;
        }
        executor.execute(() -> {
            try (Socket socket = new Socket()) {
                socket.connect(new InetSocketAddress(ip.trim(), port), 4000);
                JSObject ret = new JSObject();
                ret.put("ok", true);
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("Printer is unavailable (" + ip.trim() + ":" + port + "): " + e.getMessage());
            }
        });
    }

    @PluginMethod
    public void printRawNetwork(PluginCall call) {
        String ip = call.getString("ip");
        Integer port = call.getInt("port", 9100);
        String dataBase64 = call.getString("dataBase64");
        if (ip == null || ip.trim().isEmpty()) {
            call.reject("Printer IP address is required.");
            return;
        }
        if (dataBase64 == null || dataBase64.isEmpty()) {
            call.reject("No receipt data provided to print.");
            return;
        }
        final byte[] bytes;
        try {
            bytes = Base64.decode(dataBase64, Base64.DEFAULT);
        } catch (IllegalArgumentException e) {
            call.reject("Invalid Base64 print payload.");
            return;
        }

        executor.execute(() -> {
            try (Socket socket = new Socket()) {
                socket.connect(new InetSocketAddress(ip.trim(), port), 4000);
                socket.setSoTimeout(5000);
                OutputStream out = socket.getOutputStream();
                out.write(bytes);
                out.flush();
                JSObject ret = new JSObject();
                ret.put("printed", true);
                ret.put("bytesWritten", bytes.length);
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("Printing failed (" + ip.trim() + ":" + port + "): " + e.getMessage());
            }
        });
    }

    // ==================== CLEANUP ====================

    private void closeSocketQuietly() {
        if (outputStream != null) {
            try { outputStream.close(); } catch (IOException ignored) {}
            outputStream = null;
        }
        closeQuietly(bluetoothSocket);
        bluetoothSocket = null;
        connectedAddress = null;
        connectedName = null;
    }

    private void closeQuietly(BluetoothSocket socket) {
        if (socket != null) {
            try { socket.close(); } catch (IOException ignored) {}
        }
    }

    @Override
    protected void handleOnDestroy() {
        stopDiscoveryReceiver();
        stopBleScanQuietly();
        stopUsbReceiverQuietly();
        closeSocketQuietly();
        closeBleQuietly();
        closeUsbQuietly();
        executor.shutdownNow();
        super.handleOnDestroy();
    }
}
