import React, { useCallback, useEffect, useState } from 'react';
import {
  AppState, Button, ScrollView, StyleSheet, Text, TextInput, View,
} from 'react-native';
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
const formatter = new Intl.DateTimeFormat('en-NG', {
  timeZone: 'Africa/Lagos', dateStyle: 'medium', timeStyle: 'short',
});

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

  const run = useCallback(async (work: () => Promise<void>) => {
    setBusy(true);
    setNotice('');
    try { await work(); } catch (error) { setNotice(errorText(error)); }
    finally { setBusy(false); }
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
    const arrivals = data as unknown as Arrival[];
    setRows(arrivals.slice(0, pageSize));
    setHasNext(arrivals.length > pageSize);
    setPage(nextPage);
  }, []);

  useEffect(() => { void run(loadPerson); }, [loadPerson, run]);

  useEffect(() => {
    if (!person || adminView) return;
    const refresh = () => run(async () => {
      await load(0, false);
      setTracking(await setupGeofencing(false));
    });
    void refresh();
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') void refresh();
    });
    return () => subscription.remove();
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
  return (
    <SafeAreaView style={styles.safe}>
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <Text style={styles.brand}>EDENLIFE</Text>
        <Text accessibilityRole="header" style={styles.title}>
          {adminView ? 'Attendance dashboard' : 'Campus attendance'}
        </Text>
        {!member && <Text style={styles.notice}>Attendance backend is being configured.</Text>}
        {!adminView && !person && member && (
          <View style={styles.card}>
            <Text style={styles.heading}>Set up your attendance</Text>
            <Text>Register once on this phone. Choose your church role below.</Text>
            <TextInput style={styles.input} placeholder="First name" accessibilityLabel="First name" value={firstName} onChangeText={setFirstName} maxLength={80} />
            <TextInput style={styles.input} placeholder="Last name" accessibilityLabel="Last name" value={lastName} onChangeText={setLastName} maxLength={80} />
            <View style={styles.roles}>
              {(['Worker', 'Leader'] as const).map((role) =>
                <Text key={role} accessibilityRole="button" accessibilityState={{ selected: position === role }}
                  onPress={() => setPosition(role)} style={[styles.option, position === role && styles.selected]}>{role}</Text>)}
            </View>
            <Button title="Create profile" disabled={busy || !firstName.trim() || !lastName.trim()} onPress={() => void run(register)} />
          </View>
        )}
        {adminView && !adminReady && admin && (
          <View style={styles.card}>
            <TextInput style={styles.input} placeholder="Admin email" accessibilityLabel="Admin email" value={email} onChangeText={setEmail} autoCapitalize="none" keyboardType="email-address" />
            <TextInput style={styles.input} placeholder="Password" accessibilityLabel="Password" value={password} onChangeText={setPassword} secureTextEntry />
            <Button title="Sign in" disabled={busy || !email.trim() || !password} onPress={() => void run(adminLogin)} />
          </View>
        )}
        {!adminView && person && (
          <View style={styles.card}>
            <Text style={styles.heading}>{person.first_name} {person.last_name}</Text>
            <Text>{person.position} · {tracking || 'Checking location access…'}</Text>
            <Text>Your phone monitors enabled campus boundaries with your permission. Attendance stores the campus and arrival time.</Text>
            {!!pending && <Text>{pending} check-in{pending === 1 ? '' : 's'} pending sync</Text>}
            <Button title="Set up location permissions" disabled={busy} onPress={() => void run(async () => {
              setTracking(await setupGeofencing(true));
            })} />
            <Button title="Check in at campus" disabled={busy} onPress={() => void run(async () => {
              const result = await checkHere();
              await load(0, false);
              setNotice(result);
            })} />
          </View>
        )}
        {!!notice && <Text accessibilityLiveRegion="polite" style={styles.notice}>{notice}</Text>}
        {dashboard && (
          <View style={styles.card}>
            <Text style={styles.heading}>{adminView ? 'All arrivals' : 'My arrivals'}</Text>
            <Button title="Refresh" disabled={busy} onPress={() => void run(() => load(0, adminView))} />
            {!rows.length && <Text>{busy ? 'Loading attendance…' : 'No recorded arrivals yet.'}</Text>}
            {rows.map((row) => (
              <View key={row.user_id + row.campus_id + row.attendance_date} style={styles.arrival}>
                <Text style={styles.rowHeading}>{row.campus?.name ?? row.campus_id}</Text>
                {adminView && row.person && <Text>{row.person.first_name} {row.person.last_name} · {row.person.position}</Text>}
                <Text>{formatter.format(new Date(row.arrived_at))} WAT</Text>
              </View>
            ))}
            {page > 0 && <Button title="Previous page" disabled={busy} onPress={() => void run(() => load(page - 1, adminView))} />}
            {hasNext && <Button title="Next page" disabled={busy} onPress={() => void run(() => load(page + 1, adminView))} />}
          </View>
        )}
        {!!admin && <Button title={adminView ? 'Back to my attendance' : 'Admin dashboard'} disabled={busy}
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
  return <SafeAreaProvider><AttendanceScreen /></SafeAreaProvider>;
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: '#f2f5ef' },
  content: { padding: 22, gap: 18, width: '100%', maxWidth: 650, alignSelf: 'center' },
  brand: { color: '#225340', fontWeight: '800', letterSpacing: 3 },
  title: { color: '#132920', fontSize: 32, fontWeight: '800' },
  card: { gap: 13, padding: 18, borderRadius: 18, backgroundColor: '#fff' },
  heading: { color: '#132920', fontSize: 19, fontWeight: '700' },
  input: { borderWidth: 1, borderColor: '#a6b7ab', borderRadius: 8, padding: 12, color: '#14241c' },
  roles: { flexDirection: 'row', gap: 8 },
  option: { padding: 12, color: '#143428', backgroundColor: '#ebf0ec', borderRadius: 8 },
  selected: { color: '#fff', backgroundColor: '#225340' },
  notice: { padding: 12, color: '#163a2b', backgroundColor: '#dcebe1', borderRadius: 8 },
  arrival: { paddingVertical: 9, borderTopWidth: 1, borderColor: '#e0e8e1', gap: 4 },
  rowHeading: { fontWeight: '700' },
});
