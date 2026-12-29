import React from 'react';
import { StyleSheet, Text, TouchableOpacity } from 'react-native';
import { useNavigation } from '@react-navigation/native';

// Back button for screens (and loading views) that have no header.
export default function BackButton() {
  const navigation = useNavigation();
  return (
    <TouchableOpacity
      style={styles.button}
      accessibilityRole="button"
      onPress={() => { if (navigation.canGoBack()) navigation.goBack(); }}
    >
      <Text style={styles.text}>‹ Back</Text>
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  button: { paddingVertical: 12, paddingHorizontal: 16 },
  text: { color: '#16a34a', fontSize: 16, fontWeight: '700' },
});
