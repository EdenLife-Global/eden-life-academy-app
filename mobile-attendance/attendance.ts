import 'react-native-url-polyfill/auto';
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
  return url && key ? createClient(url, key, {
    auth: { storage, storageKey, persistSession: true, autoRefreshToken: false, detectSessionInUrl: false },
  }) : null;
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
  if (!id) throw new Error('Open the app to finish attendance setup.');
  const detectedAt = new Date(time).toISOString();
  await AsyncStorage.setItem(queue + id + '.' + campus + '.' + detectedAt,
    JSON.stringify({ campus, detectedAt }));
  await syncArrivals();
}

TaskManager.defineTask<{ eventType: Location.GeofencingEventType; region: Location.LocationRegion }>(
  task, async ({ data, error }) => {
    if (!error && data?.eventType === Location.GeofencingEventType.Enter && data.region.identifier) {
      await record(data.region.identifier, Date.now());
    }
  },
);

export async function campuses(): Promise<Campus[]> {
  if (!member) return [];
  const { data, error } = await member.from('attendance_campuses').select('id,name,latitude,longitude,radius_m');
  if (error) throw error;
  await AsyncStorage.setItem('attendance.campuses', JSON.stringify(data));
  return data;
}

export async function setupGeofencing(request: boolean) {
  const available = await campuses();
  if (!available.length) {
    if (await Location.hasStartedGeofencingAsync(task)) await Location.stopGeofencingAsync(task);
    return 'No campus is enabled yet.';
  }
  const foreground = request
    ? await Location.requestForegroundPermissionsAsync()
    : await Location.getForegroundPermissionsAsync();
  if (!foreground.granted) return 'Location access is off.';
  const background = request
    ? await Location.requestBackgroundPermissionsAsync()
    : await Location.getBackgroundPermissionsAsync();
  if (!background.granted) return 'Allow background location for automatic check-in.';
  const regions = available.sort((first, second) => first.id.localeCompare(second.id)).map((campus) => ({
    identifier: campus.id,
    latitude: campus.latitude,
    longitude: campus.longitude,
    radius: campus.radius_m,
    notifyOnEnter: true,
    notifyOnExit: false,
  }));
  const current = await TaskManager.getTaskOptionsAsync<{ regions: Location.LocationRegion[] }>(task);
  if (JSON.stringify(current?.regions) !== JSON.stringify(regions)) {
    await Location.startGeofencingAsync(task, regions);
  }
  return 'Automatic check-in enabled';
}

function distanceMeters(campus: Campus, point: Location.LocationObjectCoords) {
  const rad = Math.PI / 180;
  const haversine = Math.sin((point.latitude - campus.latitude) * rad / 2) ** 2
    + Math.cos(campus.latitude * rad) * Math.cos(point.latitude * rad)
    * Math.sin((point.longitude - campus.longitude) * rad / 2) ** 2;
  return 12_742_000 * Math.asin(Math.min(1, Math.sqrt(haversine)));
}

export async function checkHere() {
  const available: Campus[] = JSON.parse(await AsyncStorage.getItem('attendance.campuses') ?? '[]');
  if (!available.length) return 'No campus is enabled yet.';
  if (!(await Location.getForegroundPermissionsAsync()).granted) return 'Allow location access to check in.';
  const point = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High });
  const { accuracy } = point.coords;
  if (point.mocked || accuracy === null) return 'A precise location is unavailable.';
  const campus = available.find((item) => distanceMeters(item, point.coords) + accuracy <= item.radius_m);
  if (!campus) return 'Your location is outside the campus or too imprecise.';
  await record(campus.id, point.timestamp);
  return 'Campus check-in captured';
}
