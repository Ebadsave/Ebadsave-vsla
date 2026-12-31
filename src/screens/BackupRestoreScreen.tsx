import React, { useCallback, useState } from 'react';
import {
  Alert,
  ActivityIndicator,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';

import { useFocusEffect, useNavigation } from '@react-navigation/native';

import {
  getAutomaticCloudBackupConsent,
  setAutomaticCloudBackupConsent,
  getSavedCloudBackupPassphrase,
  saveAutomaticCloudBackupPassphrase,
  runAutomaticCloudBackup,
} from '../database/backup';

import {
  getAllGroups,
  type GroupRecord,
} from '../database/database';

import { getCloudflareSessionGroupId } from '../services/cloudflareApi';

import {
  exportGroupDatabaseBackup,
  uploadGroupDatabaseBackupToCloud,
  listCloudGroupBackups,
  restoreCloudGroupDatabaseBackup,
  type CloudBackupFileInfo,
} from './backup';
import BackupProgressBar from '../components/BackupProgressBar';

// =========================================================
// HELPERS
// =========================================================

function normalizeGroupNumber(
  value: string | number | null | undefined,
): string {
  return String(value ?? '').replace(/\D/g, '');
}

function getCloudflareGroupNumber(
  groupId: string | null,
): string | null {
  if (!groupId) return null;

  const match = groupId.match(/(\d{4})$/);

  return match?.[1] ?? null;
}

// =========================================================
// MAIN SCREEN
// =========================================================

export default function BackupRestoreScreen() {
  const navigation = useNavigation<any>();

  const [groupCloudBusy, setGroupCloudBusy] = useState(false);

  // Which action is running, so the bar shows under the button that was pressed.
  const [progress, setProgress] = useState<{
    place: 'restore' | 'backup' | 'auto';
    percent: number;
    label: string;
  } | null>(null);

  const [cloudBackupConsent, setCloudBackupConsent] =
    useState<boolean | null>(null);

  const [changingConsent, setChangingConsent] = useState(false);

  const [cloudBackupStatus, setCloudBackupStatus] = useState(
    'Checking automatic cloud backup status...',
  );

  const [groups, setGroups] = useState<GroupRecord[]>([]);

  const [selectedGroupId, setSelectedGroupId] =
    useState<number | null>(null);

  const [recoveryPassphrase, setRecoveryPassphrase] = useState('');

  const [showRecoveryPassphrase, setShowRecoveryPassphrase] =
    useState(false);

  const [groupNumberInput, setGroupNumberInput] = useState('');

  const [cloudGroupBackups, setCloudGroupBackups] =
    useState<CloudBackupFileInfo[]>([]);

  // =======================================================
  // LOAD AUTOMATIC BACKUP CONSENT
  // =======================================================

  const loadConsent = useCallback(async () => {
    try {
      const enabled = await getAutomaticCloudBackupConsent();

      setCloudBackupConsent(enabled);

      setCloudBackupStatus(
        enabled
          ? 'Automatic encrypted cloud backups are enabled.'
          : 'Automatic cloud backups are currently disabled.',
      );
    } catch (error) {
      console.error(
        'Could not load automatic cloud backup setting:',
        error,
      );

      setCloudBackupStatus(
        'Unable to check automatic cloud backup settings.',
      );
    }
  }, []);

  // =======================================================
  // LOAD LOCAL GROUPS AND CLOUDFLARE SESSION
  // =======================================================

  const loadGroups = useCallback(async () => {
    try {
      const result = await getAllGroups();

      setGroups(result);

      const cloudGroupId = await getCloudflareSessionGroupId();

      if (cloudGroupId) {
        const cloudNumber =
          getCloudflareGroupNumber(cloudGroupId);

        if (!cloudNumber) {
          console.warn(
            'Could not extract group number from cloud session:',
            cloudGroupId,
          );

          return;
        }

        // Populate group number even on a replacement phone.
        setGroupNumberInput(cloudNumber);

        // Local group is required for backup, not cloud restore.
        const matchingGroup = result.find(
          group =>
            normalizeGroupNumber(group.group_number) === cloudNumber,
        );

        if (matchingGroup) {
          setSelectedGroupId(matchingGroup.id);
        } else {
          setSelectedGroupId(null);

          console.log(
            `KYA ${cloudNumber} is not registered locally. Cloud restore remains available.`,
          );
        }

        return;
      }

      setSelectedGroupId(current =>
        current !== null &&
        result.some(group => group.id === current)
          ? current
          : result[0]?.id ?? null,
      );
    } catch (error) {
      console.error('Could not load local groups:', error);

      setGroups([]);
      setSelectedGroupId(null);
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      void loadConsent();
      void loadGroups();
    }, [loadConsent, loadGroups]),
  );

  // =======================================================
  // CREATE ENCRYPTED GROUP CLOUD BACKUP
  // =======================================================

  const handleUploadGroupBackup = async () => {
    // A passphrase typed here replaces the saved one; otherwise the saved one is used.
    const backupPassphrase =
      recoveryPassphrase.trim() || (await getSavedCloudBackupPassphrase());

    if (backupPassphrase.length < 12) {
      Alert.alert(
        'Passphrase Required',
        'Enter a cloud backup passphrase of at least 12 characters.',
      );
      return;
    }

    try {
      setGroupCloudBusy(true);

      const localGroups = await getAllGroups();

      setGroups(localGroups);

      const matchingGroup = localGroups.find(
        group => group.id === selectedGroupId,
      );

      if (!matchingGroup) {
        throw new Error('Choose the group to back up. No backup was uploaded.');
      }

      const cloudGroupNumber =
        normalizeGroupNumber(matchingGroup.group_number);

      setSelectedGroupId(matchingGroup.id);
      setProgress({ place: 'backup', percent: 0, label: 'Saving a copy on this phone' });

      const local = await exportGroupDatabaseBackup(
        matchingGroup.id,
      );

      if (!local.success) {
        throw new Error(local.error || local.message);
      }

      const result = await uploadGroupDatabaseBackupToCloud(
        matchingGroup.id,
        backupPassphrase,
        (percent, label) => setProgress({ place: 'backup', percent, label }),
      );

      if (!result.success) {
        throw new Error(result.error || result.message);
      }

      await saveAutomaticCloudBackupPassphrase(backupPassphrase, matchingGroup.group_number);

      Alert.alert(
        'Group Backup Saved',
        `KYA ${cloudGroupNumber}\n\n${result.message}`,
      );
    } catch (error) {
      Alert.alert(
        'Group Backup Failed',
        error instanceof Error
          ? error.message
          : 'Could not upload group backup.',
      );
    } finally {
      setGroupCloudBusy(false);
      setProgress(null);
    }
  };

  // =======================================================
  // FIND GROUP BACKUPS IN CLOUD
  // =======================================================

  const handleFindCloudGroupBackups = async () => {
    const normalizedNumber =
      normalizeGroupNumber(groupNumberInput);

    if (
      !normalizedNumber ||
      normalizedNumber.length !== 4
    ) {
      Alert.alert(
        'Invalid Group Number',
        'Enter the four-digit KYA group number, for example 2010.',
      );
      return;
    }

    if (recoveryPassphrase.trim().length < 12) {
      Alert.alert(
        'Passphrase Required',
        'Enter the same cloud backup passphrase used when the backup was created. It must contain at least 12 characters.',
      );
      return;
    }

    try {
      setGroupCloudBusy(true);

      setCloudGroupBackups([]);

      setGroupNumberInput(normalizedNumber);

      // IMPORTANT:
      // backup.ts expects KYA2010, not just 2010.
      const result = await listCloudGroupBackups(
        recoveryPassphrase,
        `KYA${normalizedNumber}`,
      );

      if (!result.success) {
        throw new Error(result.error || result.message);
      }

      setCloudGroupBackups(result.backups);

      if (result.backups.length === 0) {
        Alert.alert(
          'No Cloud Backups Found',
          result.message ||
            `No backups were found for KYA ${normalizedNumber}.`,
        );
      }
    } catch (error) {
      Alert.alert(
        'Cloud Recovery',
        error instanceof Error
          ? error.message
          : 'Could not find group backups.',
      );
    } finally {
      setGroupCloudBusy(false);
      setProgress(null);
    }
  };

  // =======================================================
  // RESTORE GROUP FROM CLOUDFLARE
  // =======================================================

  const handleRestoreCloudGroup = (
    backup: CloudBackupFileInfo,
  ) => {
    const normalizedNumber =
      normalizeGroupNumber(groupNumberInput);

    if (normalizedNumber.length !== 4) {
      Alert.alert(
        'Invalid Group Number',
        'Enter a valid four-digit KYA group number.',
      );
      return;
    }

    if (recoveryPassphrase.trim().length < 12) {
      Alert.alert(
        'Passphrase Required',
        'Enter the cloud backup passphrase.',
      );
      return;
    }

    Alert.alert(
      'Restore Group Database',
      `Restore KYA ${normalizedNumber} from this encrypted cloud backup?\n\n` +
        'This is intended for restoring a group on a new phone where the group may not yet exist in local SQLite.\n\n' +
        'Existing local records must be protected by the restore implementation.',
      [
        {
          text: 'Cancel',
          style: 'cancel',
        },
        {
          text: 'Restore',
          onPress: async () => {
            try {
              setGroupCloudBusy(true);

              // Do not require a local group on a replacement phone.
              const result =
                await restoreCloudGroupDatabaseBackup(
                  backup,
                  recoveryPassphrase,
                  normalizedNumber,
                  (percent, label) => setProgress({ place: 'restore', percent, label }),
                );

              if (!result.success) {
                throw new Error(
                  result.error || result.message,
                );
              }

              Alert.alert(
                'Group Restored',
                result.message,
              );

              await loadGroups();
            } catch (error) {
              Alert.alert(
                'Restore Failed',
                error instanceof Error
                  ? error.message
                  : 'Could not restore the cloud backup.',
              );
            } finally {
              setGroupCloudBusy(false);
              setProgress(null);
            }
          },
        },
      ],
    );
  };

  // =======================================================
  // AUTOMATIC CLOUDFLARE BACKUP CONSENT
  // =======================================================

  const handleCloudBackupConsent = async () => {
    if (cloudBackupConsent === null) return;

    const nextValue = !cloudBackupConsent;

    try {
      setChangingConsent(true);

      if (nextValue) {
        if (selectedGroupId === null) {
          throw new Error(
            'Choose a group on this phone before enabling automatic backups.',
          );
        }

        if (recoveryPassphrase.trim().length < 12) {
          throw new Error(
            'Enter a cloud backup passphrase of at least 12 characters.',
          );
        }

        await saveAutomaticCloudBackupPassphrase(
          recoveryPassphrase,
          groups.find(group => group.id === selectedGroupId)?.group_number,
        );
      }

      const saved =
        await setAutomaticCloudBackupConsent(nextValue);

      if (!saved.success) {
        throw new Error(saved.message);
      }

      if (nextValue) {
        setCloudBackupConsent(true);

        const {
          initializeAutomaticBackupTask,
        } = await import('../services/backupBackground');

        await initializeAutomaticBackupTask();

        setCloudBackupStatus(
          'Automatic encrypted cloud backup enabled. Starting the first backup.',
        );

        const result = await runAutomaticCloudBackup(true, (percent, label) =>
          setProgress({ place: 'auto', percent, label }),
        );

        setCloudBackupStatus(result.message);

        if (!result.success && !result.skipped) {
          Alert.alert(
            'Automatic Backup Pending',
            result.error || result.message,
          );
        }
      } else {
        const {
          unregisterAutomaticBackupTask,
        } = await import('../services/backupBackground');

        await unregisterAutomaticBackupTask();

        setCloudBackupConsent(false);

        setCloudBackupStatus(
          'Automatic cloud backups have been disabled.',
        );
      }
    } catch (error) {
      if (nextValue) {
        await setAutomaticCloudBackupConsent(false).catch(
          () => undefined,
        );

        setCloudBackupConsent(false);
      }

      setCloudBackupStatus(
        'Could not update automatic cloud backup settings.',
      );

      Alert.alert(
        'Automatic Backup',
        error instanceof Error
          ? error.message
          : 'Could not update automatic backup settings.',
      );
    } finally {
      setChangingConsent(false);
      setProgress(null);
    }
  };

  // =======================================================
  // USER INTERFACE
  // =======================================================

  return (
    <ScrollView
      style={styles.container}
      contentContainerStyle={styles.content}
      keyboardShouldPersistTaps="handled"
    >
      <View style={styles.header}>
        <TouchableOpacity
          accessibilityRole="button"
          style={styles.backButton}
          onPress={() => {
            if (navigation.canGoBack()) {
              navigation.goBack();
            } else {
              Alert.alert(
                'Navigation',
                'There is no previous screen to return to.',
              );
            }
          }}
        >
          <Text style={styles.backButtonText}>
            ‹ Back
          </Text>
        </TouchableOpacity>

        <Text style={styles.title}>
          Cloud Backup &amp; Restore
        </Text>

        <Text style={styles.subtitle}>
          Securely back up and restore your VSLA group using the cloud.
        </Text>
      </View>

      {/* CLOUD PASSPHRASE */}

      <View style={styles.section}>
        <Text style={styles.sectionTitle}>
          1. Cloud Backup Passphrase
        </Text>

        <Text style={styles.bodyText}>
          Needed to restore. For backup, enter it once (12 characters or
          more); afterwards leave this empty.
        </Text>

        <Text style={styles.label}>
          Recovery Passphrase
        </Text>

        <View style={styles.inputRow}>
          <TextInput
            value={recoveryPassphrase}
            onChangeText={setRecoveryPassphrase}
            placeholder="Enter cloud backup passphrase"
            secureTextEntry={!showRecoveryPassphrase}
            autoCapitalize="none"
            autoCorrect={false}
            style={styles.flexInput}
          />

          <TouchableOpacity
            accessibilityRole="button"
            onPress={() =>
              setShowRecoveryPassphrase(value => !value)
            }
            style={styles.visibilityButton}
          >
            <Text style={styles.visibilityText}>
              {showRecoveryPassphrase ? 'Hide' : 'Show'}
            </Text>
          </TouchableOpacity>
        </View>

        <Text style={styles.helperText}>
          Keep this passphrase safe. Without it, an encrypted backup
          cannot be decrypted.
        </Text>
      </View>

      {/* GROUP CLOUD BACKUP AND RESTORE */}

      <View style={styles.section}>
        <Text style={styles.sectionTitle}>
          2. Group Cloud Backup &amp; Recovery
        </Text>

        <Text style={styles.bodyText}>
          Enter the four-digit group number to locate encrypted backups
          stored in the cloud.
        </Text>

        <Text style={styles.label}>
          KYA Group Number
        </Text>

        <TextInput
          value={groupNumberInput}
          onChangeText={text => {
            setGroupNumberInput(text.toUpperCase());
            setCloudGroupBackups([]);
          }}
          placeholder="Example: 2010 or KYA2010"
          autoCapitalize="characters"
          autoCorrect={false}
          keyboardType="default"
          returnKeyType="search"
          style={styles.recoveryInput}
        />

        <TouchableOpacity
          accessibilityRole="button"
          style={[
            styles.button,
            styles.importButton,
            groupCloudBusy && styles.disabledButton,
          ]}
          onPress={() =>
            void handleFindCloudGroupBackups()
          }
          disabled={groupCloudBusy}
        >
          {groupCloudBusy ? (
            <ActivityIndicator color="#1d4ed8" />
          ) : (
            <Text style={styles.importButtonText}>
              Find Group Backups in Cloud
            </Text>
          )}
        </TouchableOpacity>

        {progress?.place === 'restore' && (
          <BackupProgressBar percent={progress.percent} label={progress.label} />
        )}

        <View style={styles.resultsContainer}>
          <Text style={styles.resultsTitle}>
            Available Cloud Backups
          </Text>

          {cloudGroupBackups.length === 0 ? (
            <View style={styles.emptyBox}>
              <Text style={styles.emptyTitle}>
                No backups displayed
              </Text>

              <Text style={styles.emptyText}>
                Enter your passphrase and group number, then tap
                Find Group Backups in Cloud.
              </Text>
            </View>
          ) : (
            cloudGroupBackups.map(backup => (
              <View
                key={backup.objectId}
                style={styles.backupCard}
              >
                <View style={styles.backupInfo}>
                  <Text style={styles.backupName}>
                    {backup.name}
                  </Text>

                  <Text style={styles.backupDetails}>
                    {backup.backupCreatedAt || backup.createdAt}
                  </Text>
                </View>

                <TouchableOpacity
                  accessibilityRole="button"
                  accessibilityLabel="Restore this cloud backup"
                  style={[
                    styles.iconButton,
                    styles.restoreButton,
                    groupCloudBusy && styles.disabledButton,
                  ]}
                  onPress={() => handleRestoreCloudGroup(backup)}
                  disabled={groupCloudBusy}
                >
                  <Text style={styles.restoreIcon}>↩</Text>
                </TouchableOpacity>
              </View>
            ))
          )}
        </View>
      </View>
      {/* CREATE GROUP CLOUD BACKUP */}

      <View style={styles.section}>
        <Text style={styles.sectionTitle}>
          3. Create Encrypted Group Backup
        </Text>

        <Text style={styles.bodyText}>
          This operation backs up an existing local group. The group must
          already be registered on this phone. Cloud restoration on a new
          phone does not have this requirement.
        </Text>

        <Text style={styles.label}>
          Local Groups Available for Backup
        </Text>

        {groups.length > 0 ? (
          groups.map(group => (
            <TouchableOpacity
              key={group.id}
              onPress={() =>
                setSelectedGroupId(group.id)
              }
              style={[
                styles.groupChoice,
                selectedGroupId === group.id &&
                  styles.groupChoiceSelected,
              ]}
            >
              <Text style={styles.groupChoiceText}>
                {selectedGroupId === group.id ? '✓ ' : ''}
                KYA {group.group_number} — {group.group_name}
              </Text>
            </TouchableOpacity>
          ))
        ) : (
          <View style={styles.emptyBox}>
            <Text style={styles.emptyText}>
              No locally registered groups are available for creating a
              backup.
            </Text>
          </View>
        )}

        <TouchableOpacity
          accessibilityRole="button"
          style={[
            styles.button,
            styles.primaryButton,
            groupCloudBusy && styles.disabledButton,
          ]}
          onPress={() =>
            void handleUploadGroupBackup()
          }
          disabled={groupCloudBusy}
        >
          {groupCloudBusy ? (
            <ActivityIndicator color="#ffffff" />
          ) : (
            <Text style={styles.buttonText}>
              Create Encrypted Group Cloud Backup
            </Text>
          )}
        </TouchableOpacity>

        {progress?.place === 'backup' && (
          <BackupProgressBar percent={progress.percent} label={progress.label} />
        )}
      </View>

      {/* AUTOMATIC CLOUD BACKUP */}

      <View style={styles.section}>
        <Text style={styles.sectionTitle}>
          Automatic Cloud Backup
        </Text>

        <Text style={styles.bodyText}>
          {cloudBackupStatus}
        </Text>

        {progress?.place === 'auto' && (
          <BackupProgressBar percent={progress.percent} label={progress.label} />
        )}

        <TouchableOpacity
          accessibilityRole="button"
          style={[
            styles.button,
            cloudBackupConsent
              ? styles.disableAutoButton
              : styles.primaryButton,
            changingConsent && styles.disabledButton,
          ]}
          onPress={() =>
            void handleCloudBackupConsent()
          }
          disabled={
            changingConsent ||
            cloudBackupConsent === null
          }
        >
          {changingConsent ? (
            <ActivityIndicator color="#ffffff" />
          ) : (
            <Text style={styles.buttonText}>
              {cloudBackupConsent
                ? 'Disable Automatic Backups'
                : 'Enable Automatic Backups'}
            </Text>
          )}
        </TouchableOpacity>

        <Text style={styles.helperText}>
          When enabled, encrypted group backups can run approximately
          every six hours, depending on Android background scheduling
          and connectivity.
        </Text>
      </View>

      {/* SECURITY INFORMATION */}

      <View style={styles.section}>
        <Text style={styles.sectionTitle}>
          Cloud Backup Security
        </Text>

        <View style={styles.infoBox}>
          <Text style={styles.infoText}>
          </Text>

          <Text style={styles.infoText}>
            • Cloud backups are encrypted before upload.
          </Text>

          <Text style={styles.infoText}>
            • A recovery passphrase of at least 12 characters is required.
          </Text>

          <Text style={styles.infoText}>
            • Group recovery does not require the group to exist in local
            SQLite beforehand.
          </Text>

          <Text style={styles.infoText}>
            • Keep your recovery passphrase secure.
          </Text>
        </View>
      </View>
    </ScrollView>
  );
}

// ===========================================================
// STYLES
// ===========================================================

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#f9fafb',
  },
  content: {
    padding: 16,
    paddingBottom: 40,
  },
  header: { marginBottom: 24 },
  backButton: {
    alignSelf: 'flex-start',
    paddingVertical: 10,
    paddingHorizontal: 14,
    marginBottom: 12,
    borderRadius: 8,
    backgroundColor: '#e5e7eb',
  },
  backButtonText: { color: '#1f2937', fontSize: 16, fontWeight: '700' },
  title: { fontSize: 26, fontWeight: 'bold', color: '#1f2937', marginBottom: 6 },
  subtitle: { fontSize: 14, color: '#6b7280', lineHeight: 20 },
  section: {
    marginBottom: 26,
    padding: 14,
    backgroundColor: '#ffffff',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#e5e7eb',
  },
  sectionTitle: { fontSize: 17, fontWeight: '700', color: '#1f2937', marginBottom: 12 },
  bodyText: { fontSize: 13, color: '#4b5563', lineHeight: 20, marginBottom: 12 },
  label: { fontSize: 13, fontWeight: '600', color: '#374151', marginTop: 12, marginBottom: 6 },
  recoveryInput: {
    height: 50,
    minHeight: 50,
    borderWidth: 1,
    borderColor: '#d1d5db',
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 0,
    backgroundColor: '#ffffff',
    color: '#111827',
    fontSize: 14,
    width: '100%',
  },
  inputRow: { flexDirection: 'row', alignItems: 'center', width: '100%' },
  flexInput: {
    flex: 1,
    height: 50,
    minHeight: 50,
    borderWidth: 1,
    borderColor: '#d1d5db',
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 0,
    backgroundColor: '#ffffff',
    color: '#111827',
    fontSize: 14,
  },
  visibilityButton: {
    height: 50,
    minHeight: 50,
    minWidth: 65,
    marginLeft: 8,
    paddingHorizontal: 12,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#16a34a',
    backgroundColor: '#f0fdf4',
    alignItems: 'center',
    justifyContent: 'center',
  },
  visibilityText: { color: '#166534', fontWeight: '600', fontSize: 12 },
  helperText: { fontSize: 12, color: '#6b7280', lineHeight: 18, marginTop: 5 },
  button: {
    minHeight: 46,
    paddingVertical: 10,
    paddingHorizontal: 12,
    borderRadius: 8,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 12,
  },
  primaryButton: { backgroundColor: '#16a34a' },
  importButton: { backgroundColor: '#dbeafe' },
  importButtonText: { color: '#1d4ed8', fontWeight: '700', fontSize: 14 },
  disableAutoButton: { backgroundColor: '#b91c1c' },
  disabledButton: { opacity: 0.5 },
  buttonText: { color: '#ffffff', fontWeight: '700', fontSize: 14 },
  infoBox: { marginTop: 12, padding: 12, borderRadius: 8, backgroundColor: '#f0fdf4' },
  infoText: { color: '#166534', fontSize: 12, lineHeight: 18, marginBottom: 4 },
  resultsContainer: { marginTop: 18 },
  resultsTitle: { fontSize: 16, fontWeight: '700', color: '#166534', marginBottom: 10 },
  emptyBox: { padding: 14, borderRadius: 8, backgroundColor: '#f3f4f6' },
  emptyTitle: { fontSize: 14, fontWeight: '700', color: '#374151', marginBottom: 5 },
  emptyText: { fontSize: 13, color: '#6b7280', lineHeight: 19 },
  backupCard: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: 12,
    marginBottom: 10,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#e5e7eb',
    backgroundColor: '#ffffff',
  },
  backupInfo: { flex: 1, paddingRight: 10 },
  backupName: { fontSize: 14, fontWeight: '700', color: '#1f2937' },
  backupDetails: { marginTop: 4, fontSize: 11, color: '#6b7280' },
  iconButton: {
    minWidth: 44,
    minHeight: 44,
    paddingHorizontal: 10,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  restoreButton: { backgroundColor: '#dcfce7', borderWidth: 1, borderColor: '#16a34a' },
  restoreIcon: { color: '#166534', fontSize: 22, fontWeight: '700' },
  groupChoice: { padding: 12, marginBottom: 8, borderWidth: 1, borderColor: '#d1d5db', borderRadius: 8 },
  groupChoiceSelected: { borderColor: '#16a34a', backgroundColor: '#f0fdf4' },
  groupChoiceText: { color: '#1f2937', fontSize: 13 },
});
