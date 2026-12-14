import 'react-native-url-polyfill/auto';
import { Linking, Platform } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { createClient } from '@supabase/supabase-js';
import * as Location from 'expo-location';
import * as SecureStore from 'expo-secure-store';
import * as TaskManager from 'expo-task-manager';

const url = process.env.EXPO_PUBLIC_SUPABASE_URL;
const key = process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
// The OS can deliver campus entry while the screen is locked.
const backgroundStorage = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK };
const storage = {
  getItem: SecureStore.getItemAsync,
  setItem: (key: string, value: string) => SecureStore.setItemAsync(key, value, backgroundStorage),
  removeItem: SecureStore.deleteItemAsync,
};

function client(storageKey: string) {
  if (!url || !key) return null;
  try {
    return createClient(url, key, {
      auth: { storage, storageKey, persistSession: true, autoRefreshToken: false, detectSessionInUrl: false },
    });
  } catch (error) {
    console.error('Attendance client failed to initialize', error);
    return null;
  }
}

export const member = client('edenlife-member');
export const admin = client('edenlife-admin');

type Campus = {
  id: string;
  name: string;
  latitude: number;
  longitude: number;
  radius_m: number;
};

const task = 'edenlife-campus-entry';
const queue = 'attendance.arrival.';
const memberIdKey = 'edenlife-attendance-member-id';

export async function rememberMember(id: string) {
  await SecureStore.setItemAsync(memberIdKey, id, backgroundStorage);
}
let activeSync: Promise<void> | null = null;

export async function pendingCount() {
  const id = await SecureStore.getItemAsync(memberIdKey);
  if (!id) return 0;
  return (await AsyncStorage.getAllKeys()).filter((entry) => entry.startsWith(queue + id + '.')).length;
}

export function syncArrivals() {
  if (activeSync) return activeSync;
  activeSync = (async () => {
    if (!member) return;
    const { data: { session } } = await member.auth.getSession();
    if (!session) return;
    const prefix = queue + session.user.id + '.';
    const entries = (await AsyncStorage.getAllKeys()).filter((entry) => entry.startsWith(prefix));
    for (const entry of entries) {
      const raw = await AsyncStorage.getItem(entry);
      if (!raw) continue;
      const { campus, detectedAt } = JSON.parse(raw);
      const { error } = await member.rpc('record_attendance', { campus, detected_at: detectedAt });
      if (!error) await AsyncStorage.removeItem(entry);
    }
  })().finally(() => { activeSync = null; });
  return activeSync;
}

async function record(campus: string, time: number) {
  if (!member) return;
  const id = await SecureStore.getItemAsync(memberIdKey);
  if (!id) return false;
  const detectedAt = new Date(time).toISOString();
  await AsyncStorage.setItem(queue + id + '.' + campus + '.' + detectedAt,
    JSON.stringify({ campus, detectedAt }));
  await syncArrivals();
  return true;
}

TaskManager.defineTask<{ eventType: Location.GeofencingEventType; region: Location.LocationRegion }>(
  task, async ({ data, error }) => {
    if (error || data?.eventType !== Location.GeofencingEventType.Enter || !data.region?.identifier) return;
    try {
      await record(data.region.identifier, Date.now());
    } catch (cause) {
      console.warn('Could not sync background attendance', cause);
    }
  },
);

export async function campuses(): Promise<Campus[]> {
  if (!member) return [];
  const { data, error } = await member.from('attendance_campuses').select('id,name,latitude,longitude,radius_m');
  if (error) throw error;
  await AsyncStorage.setItem('attendance.campuses', JSON.stringify(data));
  return data ?? [];
}

const permissionSetupKey = 'attendance.launch-location.v2';
export const foregroundPermissionNeeded = 'Allow precise location for automatic campus check-in.';
export const locationSettings = Platform.OS === 'android'
  ? 'In phone settings, choose Permissions → Location → Allow all the time and turn on precise location.'
  : 'In Settings, choose EdenLife Attendance → Location → Always and turn on Precise Location.';

function hasPreciseLocation(permission: Location.LocationPermissionResponse) {
  return permission.granted && (Platform.OS !== 'android' || permission.android?.accuracy === 'fine');
}

export async function requestLocationOnLaunch(interactive = false) {
  let foreground = await Location.getForegroundPermissionsAsync();
  if (!hasPreciseLocation(foreground)) {
    const prompted = await AsyncStorage.getItem(permissionSetupKey);
    if (foreground.canAskAgain && (interactive || !prompted)) {
      foreground = await Location.requestForegroundPermissionsAsync();
      await AsyncStorage.setItem(permissionSetupKey, 'prompted');
    }
    if (!hasPreciseLocation(foreground)) {
      if (interactive && !foreground.canAskAgain) await Linking.openSettings();
      return foregroundPermissionNeeded;
    }
  }

  const background = await Location.getBackgroundPermissionsAsync();
  if (background.granted) return '';
  if (interactive) {
    if ((Platform.OS === 'android' && Number(Platform.Version) >= 30) || !background.canAskAgain) {
      await Linking.openSettings();
    } else if ((await Location.requestBackgroundPermissionsAsync()).granted) {
      return '';
    }
  }
  return locationSettings;
}

async function recordCurrentCampus(available: Campus[]) {
  // A registration may finish inside the campus, before a transition has
  // been delivered. Bound the wait and only accept a recent, precise fix.
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const location = await Location.getLastKnownPositionAsync({ maxAge: 10_000, requiredAccuracy: 50 })
      ?? await Promise.race([
        Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High }),
        new Promise<null>((resolve) => { timeout = setTimeout(() => resolve(null), 8_000); }),
      ]);
    if (!location || location.mocked || Math.abs(Date.now() - location.timestamp) > 30_000) return;
    const { latitude, longitude, accuracy } = location.coords;
    if (accuracy === null || !Number.isFinite(accuracy) || accuracy < 0 || accuracy > 50) return;
    const radians = Math.PI / 180;
    const campus = available.find((item) => {
      const a = Math.sin((latitude - item.latitude) * radians / 2) ** 2
        + Math.cos(latitude * radians) * Math.cos(item.latitude * radians)
        * Math.sin((longitude - item.longitude) * radians / 2) ** 2;
      const distance = 12_742_000 * Math.asin(Math.min(1, Math.sqrt(a)));
      return distance + accuracy <= item.radius_m;
    });
    if (campus) await record(campus.id, location.timestamp);
  } catch (error) {
    console.warn('Could not confirm a campus arrival from the foreground', error);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

export async function setupGeofencing() {
  const foreground = await Location.getForegroundPermissionsAsync();
  if (!hasPreciseLocation(foreground)) return foregroundPermissionNeeded;
  const background = await Location.getBackgroundPermissionsAsync();
  if (!background.granted) return locationSettings;
  const available = (await campuses()).filter(({ latitude, longitude, radius_m }) =>
    Number.isFinite(latitude) && Math.abs(latitude) <= 90
    && Number.isFinite(longitude) && Math.abs(longitude) <= 180
    && Number.isFinite(radius_m) && radius_m > 0);
  if (!available.length) {
    if (await Location.hasStartedGeofencingAsync(task)) await Location.stopGeofencingAsync(task);
    return 'No campus is enabled yet.';
  }
  if (!(await Location.hasServicesEnabledAsync())) return 'Turn on your phone’s location services.';
  const regions = available.sort((first, second) => first.id.localeCompare(second.id)).map((campus) => ({
    identifier: campus.id,
    latitude: campus.latitude,
    longitude: campus.longitude,
    radius: campus.radius_m,
    notifyOnEnter: true,
    notifyOnExit: false,
  }));
  const started = await Location.hasStartedGeofencingAsync(task);
  const current = started ? await TaskManager.getTaskOptionsAsync<{ regions: Location.LocationRegion[] }>(task) : null;
  const registered = current?.regions ?? [];
  const unchanged = registered.length === regions.length && regions.every((region, index) => {
    const prior = registered[index];
    return prior?.identifier === region.identifier
      && prior.latitude === region.latitude && prior.longitude === region.longitude
      && prior.radius === region.radius && prior.notifyOnEnter === true && prior.notifyOnExit === false;
  });
  try {
    if (!unchanged) await Location.startGeofencingAsync(task, regions);
  } finally {
    await recordCurrentCampus(available);
  }
  return 'Automatic check-in enabled';
}
