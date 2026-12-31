import React from 'react';
import { StyleSheet, Text, View } from 'react-native';

export default function BackupProgressBar({ percent, label }: { percent: number; label: string }) {
  return (
    <View style={styles.box} accessibilityRole="progressbar" accessibilityValue={{ min: 0, max: 100, now: percent }}>
      <Text style={styles.text}>{label}... {percent}%</Text>
      <View style={styles.track}>
        <View style={[styles.fill, { width: `${percent}%` }]} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  box: { marginTop: 12, alignSelf: 'stretch' },
  text: { fontSize: 13, fontWeight: '700', color: '#0f172a', textAlign: 'center', marginBottom: 6 },
  track: { height: 8, borderRadius: 4, backgroundColor: '#e2e8f0', overflow: 'hidden' },
  fill: { height: 8, backgroundColor: '#16a34a' },
});
