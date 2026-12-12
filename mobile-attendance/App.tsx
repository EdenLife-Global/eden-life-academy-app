import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator, AppState, Image, Linking, Platform, Pressable, ScrollView, StatusBar, StyleSheet, Text, TextInput, View,
} from 'react-native';
import { useFonts } from 'expo-font';
import { Montserrat_800ExtraBold } from '@expo-google-fonts/montserrat/800ExtraBold';
import { Poppins_400Regular } from '@expo-google-fonts/poppins/400Regular';
import { Poppins_600SemiBold } from '@expo-google-fonts/poppins/600SemiBold';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { admin, checkHere, member, pendingCount, rememberMember, setupGeofencing, syncArrivals } from './attendance';

type Person = { first_name: string; last_name: string; position: 'Worker' | 'Leader' };
type Arrival = {
  user_id: string;
  campus_id: string;
  arrived_at: string;
  attendance_date: string;
  campus: { name: string } | null;
  person: Person | null;
};

const pageSize = 30;
function displayArrival(value: string) {
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return 'Time unavailable';
  // Lagos is UTC+1. Use UTC fields after the offset so the phone’s timezone
  // and the Android runtime’s ICU data cannot change the displayed arrival.
  const lagos = new Date(time + 3_600_000);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const hours = lagos.getUTCHours();
  const minutes = String(lagos.getUTCMinutes()).padStart(2, '0');
  return `${lagos.getUTCDate()} ${months[lagos.getUTCMonth()]} ${lagos.getUTCFullYear()} · ${hours % 12 || 12}:${minutes} ${hours >= 12 ? 'PM' : 'AM'} WAT`;
}

type ActionProps = { title: string; onPress: () => void; disabled?: boolean; secondary?: boolean };

function Action({ title, onPress, disabled, secondary }: ActionProps) {
  return (
    <Pressable accessibilityRole="button" accessibilityState={{ disabled: !!disabled }}
      disabled={disabled} onPress={onPress}
      style={({ pressed }) => [styles.action, secondary && styles.secondary, (pressed || disabled) && styles.dim]}>
      <Text style={[styles.actionText, secondary && styles.secondaryText]}>{title}</Text>
    </Pressable>
  );
}

function errorText(error: unknown) {
  return typeof error === 'object' && error && 'message' in error
    ? String(error.message) : 'Something went wrong. Try again.';
}

function AttendanceScreen() {
  const [person, setPerson] = useState<Person | null>(null);
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [position, setPosition] = useState<Person['position']>('Worker');
  const [adminView, setAdminView] = useState(false);
  const [adminReady, setAdminReady] = useState(false);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [rows, setRows] = useState<Arrival[]>([]);
  const [page, setPage] = useState(0);
  const [hasNext, setHasNext] = useState(false);
  const [pending, setPending] = useState(0);
  const [tracking, setTracking] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(true);
  const [initializing, setInitializing] = useState(true);
  const [loadedProfile, setLoadedProfile] = useState(false);

  const running = useRef(false);
  const deferredRefresh = useRef<(() => void) | null>(null);
  const run = useCallback(async (work: () => Promise<void>) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setNotice('');
    try { await work(); } catch (error) { setNotice(errorText(error)); }
    finally {
      running.current = false;
      setBusy(false);
      const refresh = deferredRefresh.current;
      deferredRefresh.current = null;
      refresh?.();
    }
  }, []);

  const loadPerson = useCallback(async () => {
    if (!member) return;
    const { data: { session }, error: sessionError } = await member.auth.getSession();
    if (sessionError) throw sessionError;
    if (!session) return;
    const { data, error } = await member.from('attendance_people')
      .select('first_name,last_name,position').eq('user_id', session.user.id).maybeSingle();
    if (error) throw error;
    if (data) {
      await rememberMember(session.user.id);
      setPerson(data);
    }
  }, []);

  async function register() {
    if (!member || !firstName.trim() || !lastName.trim()) return;
    const { data: { session }, error: sessionError } = await member.auth.getSession();
    if (sessionError) throw sessionError;
    if (!session) {
      const result = await member.auth.signInAnonymously();
      if (result.error) throw result.error;
    }
    const profile = { first_name: firstName.trim(), last_name: lastName.trim(), position };
    const { error } = await member.from('attendance_people').insert(profile);
    if (error && error.code !== '23505') throw error;
    await loadPerson();
    setTracking('Setting up automatic check-in…');
    try {
      setTracking(await setupGeofencing(true));
    } catch (error) {
      setTracking('Automatic check-in setup could not finish.');
      throw error;
    }
  }

  const load = useCallback(async (nextPage: number, staff: boolean) => {
    const client = staff ? admin : member;
    if (!client) return;
    if (!staff) {
      await syncArrivals();
      setPending(await pendingCount());
    }
    const { data, error } = await client.from('attendance_arrivals')
      .select('user_id,campus_id,arrived_at,attendance_date,campus:attendance_campuses(name),person:attendance_people(first_name,last_name,position)')
      .order('arrived_at', { ascending: false }).order('user_id').order('campus_id')
      .range(nextPage * pageSize, (nextPage + 1) * pageSize);
    if (error) throw error;
    const arrivals = (data ?? []) as unknown as Arrival[];
    setRows(arrivals.slice(0, pageSize));
    setHasNext(arrivals.length > pageSize);
    setPage(nextPage);
  }, []);

  const initialize = useCallback(async () => {
    setInitializing(true);
    try {
      await loadPerson();
      setLoadedProfile(true);
    } finally {
      setInitializing(false);
    }
  }, [loadPerson]);
  useEffect(() => { void run(initialize); }, [initialize, run]);

  useEffect(() => {
    if (!person || adminView) return;
    const refresh = () => run(async () => {
      const [history, location] = await Promise.allSettled([load(0, false), setupGeofencing(false)]);
      if (location.status === 'fulfilled') setTracking(location.value);
      if (location.status === 'rejected') setTracking('Location setup is unavailable. Use manual check-in or try again.');
      if (history.status === 'rejected') throw history.reason;
    });
    void refresh();
    const subscription = AppState.addEventListener('change', (state) => {
      if (state !== 'active') return;
      if (running.current) deferredRefresh.current = () => { void refresh(); };
      else void refresh();
    });
    return () => {
      deferredRefresh.current = null;
      subscription.remove();
    };
  }, [person, adminView, load, run]);

  async function adminLogin() {
    if (!admin) return;
    const { data, error } = await admin.auth.signInWithPassword({ email: email.trim(), password });
    setPassword('');
    if (error) throw error;
    const grant = await admin.from('attendance_admins').select('user_id')
      .eq('user_id', data.user.id).maybeSingle();
    if (grant.error || !grant.data) {
      await admin.auth.signOut({ scope: 'local' });
      throw new Error('This account does not have attendance dashboard access.');
    }
    await load(0, true);
    setAdminReady(true);
  }

  const dashboard = adminView ? adminReady : !!person;
  const autoEnabled = tracking === 'Automatic check-in enabled';
  const title = adminView ? 'Admin dashboard' : person ? 'Campus attendance' : 'Set up attendance';

  return (
    <SafeAreaView style={styles.safe}>
      <StatusBar barStyle="light-content" />
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <View style={styles.topbar}>
          <Image source={require('./assets/edenlife-wordmark.png')} style={styles.logo} resizeMode="contain" accessible={false} />
          <Text style={styles.brand}>Attendance</Text>
          {busy && <ActivityIndicator color="#28634f" accessibilityLabel="Working" />}
        </View>
        <View style={styles.hero}>
          <Text accessibilityRole="header" style={styles.title}>{title}</Text>
          <Text style={styles.heroCopy}>
            {adminView ? (adminReady ? 'Review campus arrivals and check-in times.' : 'Sign in with your authorized attendance account.')
              : person ? `Welcome, ${person.first_name}. Your check-ins appear here.`
              : 'Create your profile once on this phone, then check in when you arrive on campus.'}
          </Text>
        </View>

        {!!notice && <Text accessibilityLiveRegion="polite" style={styles.notice}>{notice}</Text>}
        {!member && <Text style={styles.notice}>The attendance service could not start. Close the app and reopen it.</Text>}
        {initializing && <Text style={styles.muted}>Loading your attendance profile…</Text>}
        {!initializing && !loadedProfile && !adminView && !!member &&
          <Action title="Retry loading profile" onPress={() => void run(initialize)} disabled={busy} />}

        {!adminView && loadedProfile && !person && member && (
          <View style={styles.card}>
            <Text style={styles.heading}>Your profile</Text>
            <Text style={styles.label}>First name</Text>
            <TextInput style={styles.input} accessibilityLabel="First name" value={firstName}
              onChangeText={setFirstName} autoCapitalize="words" autoComplete="given-name" maxLength={80} />
            <Text style={styles.label}>Last name</Text>
            <TextInput style={styles.input} accessibilityLabel="Last name" value={lastName}
              onChangeText={setLastName} autoCapitalize="words" autoComplete="family-name" maxLength={80} />
            <Text style={styles.label}>Church role</Text>
            <View style={styles.roles}>
              {(['Worker', 'Leader'] as const).map((role) =>
                <Pressable key={role} accessibilityRole="radio" accessibilityState={{ checked: position === role }}
                  onPress={() => setPosition(role)} style={[styles.option, position === role && styles.selected]}>
                  <Text style={[styles.optionText, position === role && styles.selectedText]}>{role}</Text>
                </Pressable>)}
            </View>
            <Text style={styles.muted}>
              Next, your phone will ask for location access. Allow precise location{' '}
              {Platform.OS === 'android' ? 'and select Allow all the time in Settings' : 'and choose Always if prompted'} to check in automatically.
              Attendance stores the campus and arrival time.
            </Text>
            <Action title="Create profile" disabled={busy || !firstName.trim() || !lastName.trim()}
              onPress={() => void run(register)} />
          </View>
        )}

        {adminView && !adminReady && admin && (
          <View style={styles.card}>
            <Text style={styles.heading}>Admin sign-in</Text>
            <Text style={styles.label}>Email address</Text>
            <TextInput style={styles.input} accessibilityLabel="Admin email" value={email}
              onChangeText={setEmail} autoCapitalize="none" keyboardType="email-address" autoComplete="email" />
            <Text style={styles.label}>Password</Text>
            <TextInput style={styles.input} accessibilityLabel="Password" value={password}
              onChangeText={setPassword} autoComplete="current-password" secureTextEntry />
            <Action title="Sign in" disabled={busy || !email.trim() || !password} onPress={() => void run(adminLogin)} />
          </View>
        )}

        {!adminView && person && (
          <View style={styles.card}>
            <View style={styles.sectionBar}>
              <Text style={styles.heading}>Campus check-in</Text>
              <Text style={styles.tag}>{person.position}</Text>
            </View>
            <Text style={styles.status}>{tracking || 'Checking location permissions…'}</Text>
            {!!pending && <Text style={styles.notice}>{pending} check-in{pending === 1 ? '' : 's'} waiting to sync</Text>}
            <Action title="Check in now" secondary disabled={busy} onPress={() => void run(async () => {
              const result = await checkHere();
              setNotice(result);
              if (result === 'Campus check-in captured') await load(0, false);
            })} />
            {!autoEnabled && !!tracking && tracking !== 'Setting up automatic check-in…' && (
              <Action title="Finish location setup" disabled={busy} onPress={() => void run(async () => {
                const result = await setupGeofencing(true);
                setTracking(result);
                if (result === 'Location access is off.') {
                  await Linking.openSettings();
                }
              })} />
            )}
          </View>
        )}

        {dashboard && (
          <View style={styles.card}>
            <View style={styles.sectionBar}>
              <Text style={styles.heading}>{adminView ? 'Campus arrivals' : 'Attendance history'}</Text>
              <Pressable accessibilityRole="button" disabled={busy} onPress={() => void run(() => load(0, adminView))} hitSlop={8}>
                <Text style={styles.link}>Refresh</Text>
              </Pressable>
            </View>
            {!rows.length && <Text style={styles.muted}>{busy ? 'Loading attendance…' : 'No arrivals recorded yet.'}</Text>}
            {rows.map((row) => (
              <View key={`${row.user_id}:${row.campus_id}:${row.attendance_date}`} style={styles.arrival}>
                {adminView && row.person && <Text style={styles.rowHeading}>{row.person.first_name} {row.person.last_name} · {row.person.position}</Text>}
                <Text style={styles.rowHeading}>{row.campus?.name ?? row.campus_id}</Text>
                <Text style={styles.muted}>{displayArrival(row.arrived_at)}</Text>
              </View>
            ))}
            {page > 0 && <Action title="Previous page" secondary disabled={busy} onPress={() => void run(() => load(page - 1, adminView))} />}
            {hasNext && <Action title="Next page" secondary disabled={busy} onPress={() => void run(() => load(page + 1, adminView))} />}
          </View>
        )}

        {!!admin && <Action title={adminView ? 'Back to my attendance' : 'Admin dashboard'} secondary disabled={busy}
          onPress={() => void run(async () => {
            if (admin && adminView && adminReady) {
              const { error } = await admin.auth.signOut({ scope: 'local' });
              if (error) throw error;
            }
            setAdminReady(false);
            setRows([]);
            setPage(0);
            setHasNext(false);
            setAdminView(!adminView);
          })} />}
      </ScrollView>
    </SafeAreaView>
  );
}

export default function App() {
  const [fontsLoaded, fontError] = useFonts({ Montserrat_800ExtraBold, Poppins_400Regular, Poppins_600SemiBold });
  return (
    <SafeAreaProvider>
      {fontsLoaded || fontError ? <AttendanceScreen /> : (
        <SafeAreaView style={[styles.safe, styles.loading]}>
          <ActivityIndicator color="#5ec957" accessibilityLabel="Loading EdenLife Attendance" />
        </SafeAreaView>
      )}
    </SafeAreaProvider>
  );
}

// Colors and font families match the EdenLife website.
const palette = {
  background: '#080f0e', surface: '#0d1917', panel: '#162421', inset: '#1c2e2b',
  brand: '#5ec957', text: '#ffffff', muted: '#b8c8c1', border: '#344742',
};
const regular = { fontFamily: 'Poppins_400Regular' };
const semibold = { fontFamily: 'Poppins_600SemiBold' };
const display = { fontFamily: 'Montserrat_800ExtraBold' };

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: palette.background },
  loading: { alignItems: 'center', justifyContent: 'center' },
  content: { paddingHorizontal: 20, paddingTop: 10, paddingBottom: 32, gap: 16, width: '100%', maxWidth: 650, alignSelf: 'center' },
  topbar: { flexDirection: 'row', alignItems: 'center', gap: 14, minHeight: 46 },
  logo: { width: 88, height: 45 },
  brand: { ...semibold, flex: 1, color: palette.muted, fontSize: 14, borderLeftWidth: 1, borderColor: palette.border, paddingLeft: 14 },
  hero: { padding: 22, borderRadius: 22, backgroundColor: palette.panel, borderWidth: 1, borderColor: palette.border, borderTopColor: palette.brand, gap: 10 },
  title: { ...display, color: palette.text, fontSize: 31, lineHeight: 39, letterSpacing: -0.8 },
  heroCopy: { ...regular, color: palette.muted, fontSize: 14, lineHeight: 22 },
  card: { gap: 12, padding: 17, borderRadius: 19, backgroundColor: palette.surface, borderWidth: 1, borderColor: palette.border },
  sectionBar: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  heading: { ...display, color: palette.text, fontSize: 17 },
  label: { ...semibold, color: palette.muted, fontSize: 13 },
  input: { ...regular, borderWidth: 1, borderColor: palette.border, backgroundColor: palette.background, borderRadius: 11, minHeight: 50, paddingHorizontal: 13, fontSize: 16, color: palette.text },
  roles: { flexDirection: 'row', gap: 8 },
  option: { flex: 1, minHeight: 48, alignItems: 'center', justifyContent: 'center', padding: 10, backgroundColor: palette.inset, borderWidth: 1, borderColor: palette.border, borderRadius: 11 },
  optionText: { ...semibold, color: palette.muted, fontSize: 14 },
  selected: { borderColor: palette.brand, backgroundColor: '#20382b' },
  selectedText: { color: palette.brand },
  action: { minHeight: 48, paddingHorizontal: 14, paddingVertical: 12, justifyContent: 'center', alignItems: 'center', borderRadius: 11, backgroundColor: palette.brand },
  actionText: { ...semibold, color: palette.background, fontSize: 15, textAlign: 'center' },
  secondary: { backgroundColor: palette.panel, borderWidth: 1, borderColor: palette.border },
  secondaryText: { color: palette.brand },
  dim: { opacity: 0.58 },
  muted: { ...regular, color: palette.muted, fontSize: 13, lineHeight: 21 },
  status: { ...semibold, color: palette.brand, fontSize: 14 },
  tag: { ...semibold, color: palette.brand, backgroundColor: '#20382b', borderRadius: 12, paddingHorizontal: 10, paddingVertical: 5, fontSize: 12 },
  link: { ...semibold, color: palette.brand, paddingVertical: 6 },
  notice: { ...regular, padding: 12, color: palette.text, backgroundColor: '#20382b', borderRadius: 11, lineHeight: 20 },
  arrival: { paddingTop: 12, borderTopWidth: 1, borderColor: palette.border, gap: 4 },
  rowHeading: { ...semibold, color: palette.text },
});
