import React, { useState } from 'react';
import {
  ActivityIndicator, KeyboardAvoidingView, Platform, SafeAreaView,
  ScrollView, StatusBar, StyleSheet, Text, TextInput, TouchableOpacity, View,
} from 'react-native';
import { CloudflareApiError, submitRemoteMemberRegistration } from '../services/cloudflareApi';

type Props = { navigation: any };

const ERRORS: Record<string, string> = {
  group_not_found: 'That group number was not found. Check the group number the chairman gave you. The chairman must also have synchronised the group to the cloud.',
  group_identity_ambiguous: 'That group number matches more than one group. Please ask the chairman for help.',
  registration_already_pending: 'You already have an application waiting for the chairman to approve.',
  invalid_registration_details: 'Please check your details. You must be 18 or older.',
  invalid_group_number_or_pin: 'The group number must be 4 digits and the PIN 6 to 12 digits.',
  required_registration_fields_missing_or_invalid: 'Please fill in every required field.',
};

export default function RemoteMemberRegistrationScreen({ navigation }: Props) {
  const [groupName, setGroupName] = useState('');
  const [groupNumber, setGroupNumber] = useState('');
  const [fullName, setFullName] = useState('');
  const [gender, setGender] = useState<'Male' | 'Female' | ''>('');
  const [age, setAge] = useState('');
  const [phone, setPhone] = useState('');
  const [nextOfKin, setNextOfKin] = useState('');
  const [cell, setCell] = useState('');
  const [district, setDistrict] = useState('');
  const [pin, setPin] = useState('');
  const [confirmPin, setConfirmPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);

  const goBack = () => {
    console.log('[REG] Back tapped');
    if (navigation?.canGoBack?.()) navigation.goBack();
    else navigation?.navigate('Welcome');
  };

  const submit = async () => {
    console.log('[REG] Send tapped, busy=', busy);
    if (busy) return;
    setError('');
    const digits = groupNumber.replace(/^KYA\s*/i, '').replace(/\D/g, '');
    const ageNumber = Number(age);
    if (!groupName.trim()) return setError('Enter the group name the chairman gave you.');
    if (!/^\d{4}$/.test(digits)) return setError('Enter the 4-digit group number (for example 4321).');
    if (!fullName.trim()) return setError('Enter your full name.');
    if (!gender) return setError('Choose your gender.');
    if (!Number.isInteger(ageNumber) || ageNumber < 18 || ageNumber > 120) return setError('Enter your age. You must be 18 or older.');
    if (!cell.trim()) return setError('Enter your cell / village.');
    if (!district.trim()) return setError('Enter your district.');
    if (!/^\d{6,12}$/.test(pin)) return setError('Your PIN must be 6 to 12 digits.');
    if (pin !== confirmPin) return setError('The two PINs do not match.');

    setBusy(true);
    try {
      const request = submitRemoteMemberRegistration({
        groupName: groupName.trim(),
        groupNumber: `KYA ${digits}`,
        fullName: fullName.trim(),
        gender,
        age: ageNumber,
        phone: phone.trim() || undefined,
        nextOfKin: nextOfKin.trim() || undefined,
        cell: cell.trim(),
        district: district.trim(),
        pin,
      } as any);
      const timeout = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('REQUEST_TIMEOUT')), 15000)
      );
      await Promise.race([request, timeout]);
      setPin(''); setConfirmPin(''); setDone(true);
    } catch (e: any) {
      if (e?.message === 'REQUEST_TIMEOUT' || e?.name === 'AbortError') {
        setError('Request timed out after 15 seconds. Check your internet connection and try again. Your application was NOT sent.');
      } else if (e instanceof CloudflareApiError) {
        const key = e.code && e.code in ERRORS ? e.code : e.message in ERRORS ? e.message : '';
        setError(key ? ERRORS[key] : e.message);
      } else {
        setError('Could not send your application. Check your internet connection and try again.');
      }
    } finally {
      setBusy(false);
    }
  };

  if (done) {
    return (
      <SafeAreaView style={styles.safe}>
        <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="always">
          <Text style={styles.title}>Application sent</Text>
          <View style={styles.card}>
            <Text style={styles.body}>Your application to join {groupName.trim() || 'the group'} is now waiting for the chairman to approve it.</Text>
            <Text style={styles.body}>When the chairman approves, your cloud account is created and you will be given your Member Number. Sign in with that Member Number and the PIN you just chose to see your remote passbook.</Text>
          </View>
          <TouchableOpacity style={styles.primary} onPress={goBack} activeOpacity={0.7}>
            <Text style={styles.primaryText}>Back to start</Text>
          </TouchableOpacity>
        </ScrollView>
      </SafeAreaView>
    );
  }

  const field = (
    label: string, value: string, onChange: (v: string) => void,
    options: { placeholder?: string; keyboard?: 'default' | 'number-pad' | 'phone-pad'; secure?: boolean; max?: number; optional?: boolean } = {},
  ) => (
    <View style={styles.field}>
      <Text style={styles.label}>{label}{options.optional ? ' (optional)' : ''}</Text>
      <TextInput
        style={styles.input}
        value={value}
        onChangeText={onChange}
        placeholder={options.placeholder}
        placeholderTextColor="#94a3b8"
        keyboardType={options.keyboard ?? 'default'}
        secureTextEntry={options.secure}
        maxLength={options.max}
        editable={!busy}
        autoCorrect={false}
      />
    </View>
  );

  return (
    <SafeAreaView style={styles.safe}>
      <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="always" nestedScrollEnabled>
          <Text style={styles.title}>Register remotely</Text>
          <Text style={styles.subtitle}>For members who are not at the meeting. Use the group name and group number your chairman gave you. The chairman will approve your application.</Text>

          <View style={styles.card}>
            {field('Group name', groupName, setGroupName, { placeholder: 'As given by the chairman' })}
            {field('Group number', groupNumber, (v) => setGroupNumber(v.replace(/[^\dKYAkya\s]/g, '')), { placeholder: 'e.g. 4321', keyboard: 'number-pad', max: 8 })}
          </View>

          <View style={styles.card}>
            {field('Full name', fullName, setFullName)}
            <View style={styles.field}>
              <Text style={styles.label}>Gender</Text>
              <View style={styles.row}>
                {(['Male', 'Female'] as const).map((g) => (
                  <TouchableOpacity
                    key={g}
                    activeOpacity={0.7}
                    onPress={() => { console.log('[REG] Gender tapped', g); setGender(g); }}
                    style={[styles.choice, gender === g && styles.choiceOn]}>
                    <Text style={[styles.choiceText, gender === g && styles.choiceTextOn]}>{g}</Text>
                  </TouchableOpacity>
                ))}
              </View>
              {gender ? <Text style={styles.selected}>Selected: {gender}</Text> : null}
            </View>
            {field('Age', age, (v) => setAge(v.replace(/\D/g, '')), { keyboard: 'number-pad', max: 3 })}
            {field('Phone number', phone, setPhone, { keyboard: 'phone-pad', optional: true })}
            {field('Next of kin', nextOfKin, setNextOfKin, { optional: true })}
            {field('Cell / village', cell, setCell)}
            {field('District', district, setDistrict)}
          </View>

          <View style={styles.card}>
            {field('Choose a PIN (6 to 12 digits)', pin, (v) => setPin(v.replace(/\D/g, '').slice(0, 12)), { keyboard: 'number-pad', secure: true, max: 12 })}
            {field('Confirm PIN', confirmPin, (v) => setConfirmPin(v.replace(/\D/g, '').slice(0, 12)), { keyboard: 'number-pad', secure: true, max: 12 })}
            <Text style={styles.help}>Remember this PIN. You will use it with your Member Number to sign in.</Text>
          </View>

          {error ? <Text style={styles.error}>{error}</Text> : null}

          <TouchableOpacity style={[styles.primary, busy && styles.disabled]} disabled={busy} onPress={() => void submit()} activeOpacity={0.7}>
            {busy ? <ActivityIndicator color="#fff" /> : <Text style={styles.primaryText}>Send application</Text>}
          </TouchableOpacity>
          <TouchableOpacity style={styles.backBtn} onPress={goBack} activeOpacity={0.7} hitSlop={12}>
            <Text style={styles.back}>Back</Text>
          </TouchableOpacity>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: '#f8fafc' },
  content: { padding: 20, paddingTop: 20 + (Platform.OS === 'android' ? StatusBar.currentHeight ?? 0 : 0), paddingBottom: 40, gap: 14 },
  title: { fontSize: 24, fontWeight: '800', color: '#166534' },
  subtitle: { fontSize: 14, color: '#475569', lineHeight: 21 },
  card: { backgroundColor: '#fff', borderRadius: 14, borderWidth: 1, borderColor: '#e2e8f0', padding: 14, gap: 12 },
  field: { gap: 6 },
  label: { color: '#334155', fontSize: 13, fontWeight: '700' },
  input: { borderWidth: 1, borderColor: '#cbd5e1', borderRadius: 10, paddingHorizontal: 12, paddingVertical: 11, fontSize: 15, color: '#0f172a', backgroundColor: '#fff' },
  row: { flexDirection: 'row', gap: 10 },
  choice: { flex: 1, borderWidth: 1.5, borderColor: '#16a34a', borderRadius: 10, paddingVertical: 11, alignItems: 'center', backgroundColor: '#fff' },
  choiceOn: { backgroundColor: '#16a34a' },
  choiceText: { color: '#166534', fontWeight: '700' },
  choiceTextOn: { color: '#fff' },
  selected: { color: '#166534', fontSize: 12, fontWeight: '700' },
  help: { color: '#64748b', fontSize: 12, lineHeight: 18 },
  body: { color: '#334155', fontSize: 15, lineHeight: 23 },
  error: { color: '#b91c1c', backgroundColor: '#fef2f2', borderRadius: 10, padding: 12, lineHeight: 20 },
  primary: { backgroundColor: '#16a34a', borderRadius: 12, paddingVertical: 16, alignItems: 'center' },
  primaryText: { color: '#fff', fontWeight: '800', fontSize: 16 },
  disabled: { opacity: 0.5 },
  backBtn: { paddingVertical: 12, alignItems: 'center' },
  back: { color: '#166534', fontWeight: '700', textAlign: 'center', paddingVertical: 8 },
});
