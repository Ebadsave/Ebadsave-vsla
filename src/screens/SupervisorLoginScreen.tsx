import React, { useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Platform,
  SafeAreaView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';

import type { RootStackParamList } from '../../App';
import { describeError, supervisorLogin } from '../services/supervisorApi';

type Props = NativeStackScreenProps<RootStackParamList, 'SupervisorLogin'>;

export default function SupervisorLoginScreen({ navigation }: Props) {
  const [phone, setPhone] = useState('');
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);

  const signIn = async () => {
    if (busy) return;
    if (phone.replace(/\D/g, '').length < 9) {
      Alert.alert('Phone number', 'Enter the phone number the Chairman registered for you.');
      return;
    }
    if (!/^\d{4}$/.test(pin)) {
      Alert.alert('PIN', 'Enter your 4-digit PIN.');
      return;
    }
    setBusy(true);
    try {
      await supervisorLogin(phone, pin);
      setPin('');
      navigation.replace('SupervisorDashboard');
    } catch (error) {
      Alert.alert('Could not sign in', describeError(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SafeAreaView style={styles.container}>
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={styles.inner}>
        <Text style={styles.title}>Supervisor Login</Text>
        <Text style={styles.note}>
          Enter your phone number and the 4-digit PIN the Chairman sent you. You will see only your assigned group, view only.
        </Text>

        <Text style={styles.label}>Phone number</Text>
        <TextInput style={styles.input} value={phone} onChangeText={setPhone} keyboardType="phone-pad" placeholder="e.g. 0772123456" />

        <Text style={styles.label}>PIN</Text>
        <TextInput
          style={styles.input}
          value={pin}
          onChangeText={(t) => setPin(t.replace(/\D/g, '').slice(0, 4))}
          keyboardType="number-pad"
          secureTextEntry
          maxLength={4}
          placeholder="4 digits"
        />

        <TouchableOpacity style={[styles.primary, busy && styles.disabled]} disabled={busy} onPress={signIn}>
          {busy ? <ActivityIndicator color="#fff" /> : <Text style={styles.primaryText}>Sign in</Text>}
        </TouchableOpacity>

        <TouchableOpacity style={styles.secondary} onPress={() => navigation.goBack()}>
          <Text style={styles.secondaryText}>Back</Text>
        </TouchableOpacity>
        <View />
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#f8fafc' },
  inner: { flex: 1, padding: 22, justifyContent: 'center' },
  title: { fontSize: 26, fontWeight: '800', color: '#16a34a', marginBottom: 8 },
  note: { color: '#475569', fontSize: 14, lineHeight: 20, marginBottom: 18 },
  label: { color: '#334155', fontWeight: '700', marginTop: 10, marginBottom: 5 },
  input: { backgroundColor: '#fff', borderColor: '#cbd5e1', borderWidth: 1, borderRadius: 10, padding: 12, fontSize: 16, color: '#0f172a' },
  primary: { backgroundColor: '#16a34a', borderRadius: 12, paddingVertical: 15, marginTop: 20 },
  primaryText: { color: '#fff', textAlign: 'center', fontWeight: '800', fontSize: 16 },
  secondary: { backgroundColor: '#fff', borderColor: '#16a34a', borderWidth: 1.5, borderRadius: 12, paddingVertical: 13, marginTop: 12 },
  secondaryText: { color: '#166534', textAlign: 'center', fontWeight: '700', fontSize: 15 },
  disabled: { opacity: 0.6 },
});
