import React, { useCallback, useRef, useState } from 'react';
import {
  Alert,
  Linking,
  Modal,
  SafeAreaView,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useFocusEffect } from '@react-navigation/native';

import {
  getAllGroups,
  getHomeDashboardSummary,
  getLastConcludedMeeting,
  getMembersByGroupId,
  getGroupMemberCount,
  hasValidAppAccessAuthorization,
  getOpenMeeting,
  type FundBreakdown,
  type GroupRecord,
  type MemberRecord,
} from '../database/database';

type HomeScreenProps = {
  navigation: any;
  route?: any;
};

// Keep one explicit selection so the group name on screen and all data queries
// always use the same group, including after navigating away and returning.
import { setOpenGroup } from '../subscription/subscriptionService';
import { startTap } from '../utils/latestTap';

export const ACTIVE_GROUP_STORAGE_KEY = '@ebadsave/activeGroupId';

type Dashboard = {
  savings: number;
  loanFund: number;
  moneyInBox: number;
  loanRepayment: number;
  socialFund: number;
  fines: number;
  externalFund: number;
  expenditureFund: number;
  insuranceFund: number;
  fundBalance: number;
  loansOut: number;
  outstandingFines: number;
  members: number;
  currency: string;
  openMeetingId: number | null;
  lastClosedMeetingId: number | null;
  totalPaid: number;
  baselineMode: boolean;
  historicalPending: boolean;
  loanFundPending: boolean;
  historical: { members: number; records: number; postedRecords: number; orphanEntries: number } | null;
  fundBreakdown: FundBreakdown | null;
};

const emptyDashboard: Dashboard = {
  savings: 0,
  loanFund: 0,
  moneyInBox: 0,
  loanRepayment: 0,
  socialFund: 0,
  fines: 0,
  externalFund: 0,
  expenditureFund: 0,
  insuranceFund: 0,
  fundBalance: 0,
  loansOut: 0,
  outstandingFines: 0,
  members: 0,
  currency: '',
  openMeetingId: null,
  lastClosedMeetingId: null,
  totalPaid: 0,
  baselineMode: false,
  historicalPending: false,
  loanFundPending: false,
  historical: null,
  fundBreakdown: null,
};

const money = (currency: string, value: number) => {
  const amount = Number(value || 0).toLocaleString();
  return currency?.trim() ? `${currency.trim()} ${amount}` : amount;
};

// Old-book entries that are not confirmed yet are never shown as numbers on Home.
const PENDING_LABEL = 'PENDING';

// Must match the deployed Cloudflare Worker name and account subdomain.
const SUPPORT_ADMIN_URL = 'https://ebadsave-vsla-cloudflare.info-ebadsave.workers.dev/support-admin';

export default function HomeScreen({ navigation, route }: HomeScreenProps) {
  const routeGroupId = typeof route?.params?.groupId === 'number'
    ? route.params.groupId
    : undefined;

  const [activeGroup, setActiveGroup] = useState<GroupRecord | null>(null);
  const [availableGroups, setAvailableGroups] = useState<GroupRecord[]>([]);
  const [groupPickerVisible, setGroupPickerVisible] = useState(false);
  const [executiveMemberId, setExecutiveMemberId] = useState<number | null>(null);
  const [adminMemberId, setAdminMemberId] = useState<number | null>(null);
  const [dashboard, setDashboard] = useState<Dashboard>(emptyDashboard);
  const [lastMeetingNumber, setLastMeetingNumber] = useState<number | null>(null);
  const [currentMeetingNumber, setCurrentMeetingNumber] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);

  // The group whose totals are already on screen.
  const shownGroupId = useRef<number | null>(null);

  const loadHome = useCallback(async (preferredGroupId?: number) => {
    try {
      setLoading(true);

      const [allGroups, savedGroupId] = await Promise.all([
        getAllGroups(),
        AsyncStorage.getItem(ACTIVE_GROUP_STORAGE_KEY),
      ]);

      const activeGroups = allGroups.filter(
        (item: GroupRecord) => ['active', 'registered'].includes(item.status?.toLowerCase() ?? ''),
      );

      setAvailableGroups(activeGroups);

      const storedId = savedGroupId ? Number(savedGroupId) : NaN;
      const requestedId = preferredGroupId ?? storedId;
      const group = Number.isFinite(requestedId)
        ? activeGroups.find((item: GroupRecord) => item.id === requestedId) || null
        : activeGroups[0] || null;

      if (!group) {
        setActiveGroup(null);
        if (activeGroups.length > 0) {
          Alert.alert(
            'Group Authorization required',
            'Select your registered group through Group Authorization before opening it.',
          );
          navigation.reset({ index: 0, routes: [{ name: 'PreAppAuthorization' }] });
        }
        return;
      }

      const groupMemberCount = await getGroupMemberCount(group.id);
      if (groupMemberCount > 0 && !(await hasValidAppAccessAuthorization(group.id))) {
        setActiveGroup(null);
        setDashboard(emptyDashboard);
        shownGroupId.current = null;
        await AsyncStorage.removeItem(ACTIVE_GROUP_STORAGE_KEY);
        Alert.alert(
          'Group Authorization required',
          'This group is already registered. Open it via Group Authorization.',
        );
        navigation.reset({ index: 0, routes: [{ name: 'PreAppAuthorization' }] });
        return;
      }

      await setOpenGroup(group.id);
      setActiveGroup(group);
      // Coming back to the same group keeps its figures on screen while they refresh.
      if (shownGroupId.current !== group.id) {
        setDashboard(emptyDashboard);
        setExecutiveMemberId(null);
        setAdminMemberId(null);
        setLastMeetingNumber(null);
        setCurrentMeetingNumber(null);
      }

      if (!group) return;

      await AsyncStorage.setItem(
        ACTIVE_GROUP_STORAGE_KEY,
        String(group.id),
      );

      const members = await getMembersByGroupId(group.id);

      const executive = members.find(
        (member: MemberRecord) =>
          member.status?.toLowerCase() === 'active' &&
          (
            member.role?.toLowerCase() === 'executive' ||
            Number(member.is_super_user ?? 0) === 1
          ),
      );

      setExecutiveMemberId(executive?.id ?? null);

      // Historical migration approval must use the actual group Admin,
      // not the executive selected for routine meeting operations.
      const admin = members.find((member: MemberRecord) => {
        if (member.status?.toLowerCase() !== 'active') return false;

        const roles = [
          member.role ?? '',
          ...(member.assigned_roles ?? '').split(','),
        ].map((role) => role.trim().toLowerCase());

        return Number(member.is_super_user ?? 0) === 1 ||
          roles.includes('admin') ||
          roles.includes('group admin');
      });

      setAdminMemberId(admin?.id ?? null);

      // Until the first meeting sits, the summary uses the SAME historical
      // totals function as Check All Records (latest intake only), so the two
      // screens always agree.
      const summary = await getHomeDashboardSummary(group.id);

      // summary.members is the database count for this group ID:
      // COUNT(*) FROM members WHERE group_id = ? AND status = 'active'.
      // It is used as-is so Home and the other totals share one query path.
      setDashboard(summary);
      shownGroupId.current = group.id;

      const last = summary.lastClosedMeetingId
        ? await getLastConcludedMeeting(group.id)
        : null;

      const open = summary.openMeetingId
        ? await getOpenMeeting(group.id)
        : null;

      setLastMeetingNumber(last?.meeting_number ?? null);
      setCurrentMeetingNumber(open?.meeting_number ?? null);

    } catch (error) {
      console.error('Failed to load Home dashboard:', error);

      Alert.alert(
        'Home screen error',
        'Unable to load the selected group and its database totals.',
      );
    } finally {
      setLoading(false);
    }
  }, [navigation]);

  const switchToGroup = async (group: GroupRecord) => {
    try {
      setGroupPickerVisible(false);
      if (activeGroup?.id === group.id) return;
      const memberCount = await getGroupMemberCount(group.id);
      if (memberCount > 0) {
        await AsyncStorage.removeItem(ACTIVE_GROUP_STORAGE_KEY);
        navigation.reset({ index: 0, routes: [{ name: 'PreAppAuthorization' }] });
        return;
      }
      await AsyncStorage.setItem(ACTIVE_GROUP_STORAGE_KEY, String(group.id));
      await loadHome(group.id);

    } catch (error) {
      console.error('Failed to switch group:', error);

      Alert.alert(
        'Group switch failed',
        'Could not switch to the selected group. Please try again.',
      );
    }
  };

  useFocusEffect(
    useCallback(() => {
      let focused = true;

      const loadRequestedGroup = async () => {
        await loadHome(routeGroupId);

        if (focused && routeGroupId !== undefined) {
          navigation.setParams?.({ groupId: undefined });
        }
      };

      void loadRequestedGroup();

      return () => {
        focused = false;
      };
    }, [loadHome, navigation, routeGroupId]),
  );

  const requireGroup = () => {
    if (!activeGroup) {
      Alert.alert(
        'No Active Group',
        'Please register a group before continuing.',
      );
      return false;
    }

    return true;
  };

  const openGroupManagement = () => {
    if (!requireGroup()) return;
    navigation.navigate('GroupManagement', {
      groupId: activeGroup!.id,
      executiveMemberId: executiveMemberId ?? 0,
    });
  };

  const requireExecutive = () => {
    if (!requireGroup()) return false;

    if (!executiveMemberId) {
      Alert.alert(
        'Executive Required',
        'Please assign an executive member first.',
      );
      return false;
    }

    return true;
  };


  const currentMeeting = async () => {
    if (!requireExecutive()) return;

    const isLatestTap = startTap();
    const meeting = await getOpenMeeting(activeGroup!.id);
    if (!isLatestTap() || !navigation.isFocused()) return;

    if (!meeting) {
      Alert.alert(
        'No Current Meeting',
        'There is no open meeting. Start a new meeting first.',
      );
      return;
    }

    navigation.navigate('MeetingRollCall', {
      groupId: activeGroup!.id,
      meetingId: meeting.id,
      executiveMemberId: executiveMemberId!,
    });
  };

  const openFinancialTransactions = async () => {
    if (!requireExecutive()) return;

    const isLatestTap = startTap();
    const meeting = await getOpenMeeting(activeGroup!.id);
    if (!isLatestTap() || !navigation.isFocused()) return;

    if (!meeting) {
      Alert.alert(
        'No Current Meeting',
        'Start a new meeting before opening its financial transactions.',
      );
      return;
    }

    navigation.navigate('FinancialTransactions', {
      groupId: activeGroup!.id,
      meetingId: meeting.id,
      executiveMemberId: executiveMemberId!,
      currency: dashboard.currency,
    });
  };

  const previousSummary = async () => {
    if (!requireGroup()) return;

    const isLatestTap = startTap();
    const meeting = await getLastConcludedMeeting(activeGroup!.id);
    if (!isLatestTap() || !navigation.isFocused()) return;

    if (!meeting) {
      Alert.alert(
        'No Meeting Summary',
        'No concluded meeting is available yet.',
      );
      return;
    }

    navigation.navigate('MeetingSummary', {
      groupId: activeGroup!.id,
      meetingId: meeting.id,
      meetingNumber: meeting.meeting_number,
    });
  };

  const navigateWithGroup = (
    screen: string,
    extra: Record<string, unknown> = {},
  ) => {
    if (!requireExecutive()) return;

    navigation.navigate(screen, {
      groupId: activeGroup!.id,
      executiveMemberId: executiveMemberId!,
      adminMemberId: adminMemberId ?? undefined,
      currency: dashboard.currency,
      ...extra,
    });
  };

  const startMeeting = () => {
    if (!requireExecutive()) return;

    navigation.navigate('NewMeeting', {
      groupId: activeGroup!.id,
      executiveMemberId: executiveMemberId!,
    });
  };

  const openLoanDisbursement = async () => {
    if (!requireExecutive()) return;

    const isLatestTap = startTap();
    const meeting = await getOpenMeeting(activeGroup!.id);
    if (!isLatestTap() || !navigation.isFocused()) return;

    navigation.navigate('LoanDisbursement', {
      groupId: activeGroup!.id,
      meetingId: meeting?.id ?? 0,
      executiveMemberId: executiveMemberId!,
      currency: dashboard.currency,
    });
  };





  // Home shows CONFIRMED old-book totals only. Until every record is confirmed: PENDING.
  const pending = dashboard.historicalPending;
  const shown = (value: number) =>
    pending ? PENDING_LABEL : money(dashboard.currency, value);

  const cards = [
    {
      title: 'Total Savings',
      value: shown(dashboard.savings),
      icon: 'S',
      action: () => navigateWithGroup('FinancialTransactions'),
    },
    {
      title: 'Money in Box',
      // Same figure as the meeting messages.
      value: dashboard.loanFundPending
        ? PENDING_LABEL
        : money(dashboard.currency, dashboard.moneyInBox),
      icon: 'B',
      action: () => navigateWithGroup('FinancialTransactions'),
    },
    {
      title: 'Loan Fund',
      // PENDING until the first meeting confirms the box count.
      value: dashboard.loanFundPending
        ? PENDING_LABEL
        : money(dashboard.currency, dashboard.loanFund),
      icon: 'C',
      action: () => navigateWithGroup('FinancialTransactions'),
    },
    {
      title: 'Loans Out (Unpaid)',
      value: shown(dashboard.loansOut),
      icon: 'L',
      action: () => navigateWithGroup('Loans'),
    },
    {
      title: 'Total Paid',
      value: shown(dashboard.totalPaid),
      icon: 'P',
      action: () => navigateWithGroup('HistoricalMigrationReview'),
    },
    {
      title: 'Members',
      value: String(dashboard.members),
      icon: 'M',
      action: openGroupManagement,
    },
    {
      title: 'Fund Balance',
      value: dashboard.loanFundPending
        ? PENDING_LABEL
        : money(dashboard.currency, dashboard.fundBalance),
      icon: 'F',
      action: () => navigateWithGroup('FinancialTransactions'),
    },
    {
      title: 'Expenditure',
      value: money(
        dashboard.currency,
        Math.abs(dashboard.expenditureFund),
      ),
      icon: 'E',
      action: () => navigateWithGroup('MiscellaneousTransactions'),
    },
    {
      title: 'Insurance Fund',
      value: shown(dashboard.insuranceFund),
      icon: 'I',
      action: () => navigateWithGroup('Insurance'),
    },
    {
      title: 'Fines Fund (Collected)',
      value: shown(dashboard.fines),
      icon: 'N',
      action: () => navigateWithGroup('Fines'),
    },
    {
      title: 'Outstanding Fines',
      value: money(dashboard.currency, dashboard.outstandingFines),
      icon: '!',
      action: () => navigateWithGroup('Fines'),
    },
  ];

  return (
    <SafeAreaView style={styles.container}>
      <View style={styles.header}>
        <TouchableOpacity
          style={styles.headerInfo}
          activeOpacity={1}
          delayLongPress={5000}
          onLongPress={() => {
            Linking.openURL(SUPPORT_ADMIN_URL).catch(() =>
              Alert.alert('Unable to open Support', 'Check your internet connection and try again.'),
            );
          }}
          accessibilityRole="button"
          accessibilityLabel="Ebadsave logo and app title"
          accessibilityHint="Restricted App Owner access. Press and hold the E or the Ebadsave title area for five seconds."
        >
          <View style={styles.logo}>
            <Text style={styles.logoText}>E</Text>
          </View>

          <View style={styles.titleContainer}>
            <Text style={styles.appName}>Ebadsave VSLA</Text>
            <Text style={styles.tagline}>
              save together,grow together
            </Text>
          </View>
        </TouchableOpacity>

        <View style={styles.headerButtons}>
          <TouchableOpacity
            style={styles.headerButton}
            onPress={() => navigation.navigate('Constitution')}
          >
            <Text style={styles.headerButtonText}>Constitution</Text>
          </TouchableOpacity>

          <TouchableOpacity
            style={styles.headerButton}
            onPress={() =>
              requireGroup() &&
              navigation.navigate('SetupRules', {
                groupId: activeGroup!.id,
              })
            }
          >
            <Text style={styles.headerButtonText}>Setup Rules</Text>
          </TouchableOpacity>

          <TouchableOpacity
            style={styles.headerButton}
            onPress={() =>
              requireGroup() &&
              navigation.navigate('GroupSettings', {
                groupId: activeGroup!.id,
              })
            }
          >
            <Text style={styles.headerButtonText}>Settings</Text>
          </TouchableOpacity>

          <TouchableOpacity
            style={styles.headerButton}
            onPress={() =>
              requireGroup() &&
              navigation.navigate('GroupSettings', {
                groupId: activeGroup!.id,
              })
            }
          >
            <Text style={styles.headerButtonText}>Settings</Text>
          </TouchableOpacity>
        </View>
      </View>

      <ScrollView
        showsVerticalScrollIndicator={false}
        contentContainerStyle={styles.content}
      >
        <View style={styles.groupSwitcherRow}>
          <View style={styles.groupTitleArea}>
            <Text style={styles.groupTitle}>
              {activeGroup
                ? `KYA ${activeGroup.group_number} • ${activeGroup.group_name}`
                : 'No active group'}
            </Text>

            {activeGroup ? (
              <Text style={styles.groupSubtitle}>
                {activeGroup.district}, {activeGroup.country}
              </Text>
            ) : null}
          </View>

          <TouchableOpacity
            style={styles.switchGroupButton}
            onPress={() => setGroupPickerVisible(true)}
            activeOpacity={0.8}
          >
            <Text style={styles.switchGroupButtonText}>
              Switch group ▾
            </Text>
          </TouchableOpacity>
        </View>

        <View style={styles.cardsGrid}>
          {cards.map((card) => (
            <TouchableOpacity
              key={card.title}
              style={styles.card}
              onPress={card.action}
              activeOpacity={0.8}
            >
              <View style={styles.iconCircle}>
                <Text style={styles.iconText}>{card.icon}</Text>
              </View>

              <Text style={styles.cardTitle}>{card.title}</Text>
              <Text style={styles.cardValue}>{card.value}</Text>
            </TouchableOpacity>
          ))}
        </View>

        <View style={styles.navigationSection}>
          <Text style={styles.sectionTitle}>Quick Navigation</Text>

          <TouchableOpacity
            style={styles.actionButton}
            onPress={() => navigateWithGroup('SavingsLoansOverview')}
          >
            <Text style={styles.actionButtonText}>Savings & Loans</Text>
            <Text style={styles.buttonSubtext}>Member savings, loan history, rotating fund and insurance</Text>
          </TouchableOpacity>

          <TouchableOpacity
            style={styles.actionButton}
            onPress={openLoanDisbursement}
          >
            <Text style={styles.actionButtonText}>
              Loan Disbursement
            </Text>
          </TouchableOpacity>

          <TouchableOpacity
            style={styles.actionButton}
            onPress={openFinancialTransactions}
          >
            <Text style={styles.actionButtonText}>
              Financial Transactions
            </Text>
          </TouchableOpacity>
        </View>

        <View style={styles.meetingPanel}>
          <Text style={styles.sectionTitle}>Meeting</Text>

          {dashboard.openMeetingId ? (
            <TouchableOpacity
              style={styles.primaryButton}
              onPress={currentMeeting}
            >
              <Text style={styles.primaryButtonText}>
                Current Meeting
              </Text>

              <Text style={styles.buttonSubtext}>
                Resume meeting #{currentMeetingNumber ?? 'open'}
              </Text>
            </TouchableOpacity>
          ) : (
            <TouchableOpacity
              style={styles.primaryButton}
              onPress={startMeeting}
            >
              <Text style={styles.primaryButtonText}>
                Start New Meeting
              </Text>

              <Text style={styles.buttonSubtext}>
                Register and continue with a new meeting
              </Text>
            </TouchableOpacity>
          )}

          {dashboard.lastClosedMeetingId && (
            <TouchableOpacity
              style={styles.secondaryButton}
              onPress={previousSummary}
            >
              <Text style={styles.secondaryButtonText}>
                Read Previous Meeting Summary
                {lastMeetingNumber ? ` #${lastMeetingNumber}` : ''}
              </Text>
            </TouchableOpacity>
          )}
        </View>

        <TouchableOpacity
          style={styles.groupManagementButton}
          onPress={openGroupManagement}
          activeOpacity={0.85}
        >
          <Text style={styles.groupManagementButtonTitle}>Group Management</Text>
          <Text style={styles.groupManagementButtonSubtitle}>
            Manage members, historical records, backup, and group data
          </Text>
        </TouchableOpacity>
      </ScrollView>

      <Modal
        visible={groupPickerVisible}
        transparent
        animationType="fade"
        onRequestClose={() => setGroupPickerVisible(false)}
      >
        <View style={styles.modalOverlay}>
          <View style={styles.groupPickerCard}>
            <Text style={styles.groupPickerTitle}>
              Switch group
            </Text>

            <Text style={styles.groupPickerDescription}>
              Choose a registered active group. The dashboard and next
              screens will use only that group’s data.
            </Text>

            {availableGroups.length === 0 ? (
              <Text style={styles.noGroupsText}>
                No active registered groups were found.
              </Text>
            ) : (
              <ScrollView
                style={styles.groupPickerList}
                keyboardShouldPersistTaps="handled"
              >
                {availableGroups.map((group) => {
                  const selected = group.id === activeGroup?.id;

                  return (
                    <TouchableOpacity
                      key={group.id}
                      style={[
                        styles.groupOption,
                        selected && styles.groupOptionSelected,
                      ]}
                      onPress={() => void switchToGroup(group)}
                      activeOpacity={0.8}
                    >
                      <View style={styles.groupOptionText}>
                        <Text style={styles.groupOptionNumber}>
                          KYA {group.group_number}
                        </Text>

                        <Text style={styles.groupOptionName}>
                          {group.group_name}
                        </Text>

                        <Text style={styles.groupOptionLocation}>
                          {group.district}, {group.country}
                        </Text>
                      </View>

                      <Text style={styles.groupOptionStatus}>
                        {selected ? 'CURRENT' : 'SELECT'}
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </ScrollView>
            )}

            <TouchableOpacity
              style={styles.cancelPickerButton}
              onPress={() => setGroupPickerVisible(false)}
              activeOpacity={0.8}
            >
              <Text style={styles.cancelPickerText}>
                Cancel
              </Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#fff',
  },
  header: {
    backgroundColor: '#16a34a',
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 14,
  },
  headerInfo: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  logo: {
    width: 48,
    height: 48,
    borderRadius: 24,
    backgroundColor: '#fff',
    justifyContent: 'center',
    alignItems: 'center',
  },
  logoText: {
    fontSize: 26,
    fontWeight: '800',
    color: '#16a34a',
  },
  titleContainer: {
    marginLeft: 12,
  },
  appName: {
    fontSize: 20,
    fontWeight: '700',
    color: '#fff',
  },
  tagline: {
    marginTop: 2,
    fontSize: 12,
    color: '#fff',
  },
  headerButtons: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    marginTop: 12,
    gap: 8,
  },
  headerButton: {
    backgroundColor: '#fff',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
  },
  headerButtonText: {
    color: '#16a34a',
    fontSize: 13,
    fontWeight: '700',
  },
  content: {
    padding: 16,
    paddingBottom: 32,
  },
  groupSwitcherRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 12,
    gap: 10,
  },
  groupTitleArea: {
    flex: 1,
  },
  groupTitle: {
    fontSize: 15,
    fontWeight: '700',
    color: '#166534',
  },
  groupSubtitle: {
    fontSize: 12,
    color: '#64748b',
    marginTop: 4,
  },
  switchGroupButton: {
    backgroundColor: '#dcfce7',
    borderColor: '#86efac',
    borderWidth: 1,
    borderRadius: 9,
    paddingHorizontal: 11,
    paddingVertical: 10,
  },
  switchGroupButtonText: {
    color: '#166534',
    fontWeight: '800',
    fontSize: 12,
  },
  modalOverlay: {
    flex: 1,
    backgroundColor: 'rgba(15, 23, 42, 0.55)',
    justifyContent: 'center',
    padding: 20,
  },
  groupPickerCard: {
    backgroundColor: '#ffffff',
    borderRadius: 16,
    padding: 18,
    maxHeight: '85%',
  },
  groupPickerTitle: {
    color: '#14532d',
    fontSize: 21,
    fontWeight: '800',
  },
  groupPickerDescription: {
    color: '#64748b',
    fontSize: 13,
    lineHeight: 19,
    marginTop: 6,
    marginBottom: 12,
  },
  groupPickerList: {
    flexGrow: 0,
    flexShrink: 1,
  },
  groupOption: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1,
    borderColor: '#e5e7eb',
    borderRadius: 11,
    padding: 12,
    marginTop: 8,
    backgroundColor: '#ffffff',
  },
  groupOptionSelected: {
    borderColor: '#16a34a',
    backgroundColor: '#f0fdf4',
  },
  groupOptionText: {
    flex: 1,
    paddingRight: 8,
  },
  groupOptionNumber: {
    color: '#16a34a',
    fontSize: 12,
    fontWeight: '800',
  },
  groupOptionName: {
    color: '#111827',
    fontSize: 15,
    fontWeight: '700',
    marginTop: 2,
  },
  groupOptionLocation: {
    color: '#64748b',
    fontSize: 11,
    marginTop: 3,
  },
  groupOptionStatus: {
    color: '#15803d',
    fontSize: 10,
    fontWeight: '800',
  },
  noGroupsText: {
    color: '#b45309',
    backgroundColor: '#fffbeb',
    borderRadius: 9,
    padding: 12,
    marginTop: 8,
  },
  cancelPickerButton: {
    borderWidth: 1,
    borderColor: '#d1d5db',
    borderRadius: 9,
    paddingVertical: 12,
    alignItems: 'center',
    marginTop: 14,
  },
  cancelPickerText: {
    color: '#334155',
    fontWeight: '700',
  },
  backupButtonsRow: {
    flexDirection: 'row',
    gap: 10,
    marginBottom: 14,
  },
  backupProviderButton: {
    flex: 1,
    minHeight: 82,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 13,
    justifyContent: 'center',
  },
  cloudflareButton: {
    backgroundColor: '#fff7ed',
    borderWidth: 1,
    borderColor: '#f97316',
  },
  backupProviderTitle: {
    color: '#ffffff',
    fontSize: 14,
    fontWeight: '800',
  },
  backupProviderSubtitle: {
    color: '#ffffff',
    fontSize: 11,
    marginTop: 5,
  },
  cloudflareButtonTitle: {
    color: '#9a3412',
  },
  auditExportButton: {
    backgroundColor: '#f0fdf4',
    borderWidth: 1,
    borderColor: '#16a34a',
  },
  auditExportTitle: {
    color: '#166534',
  },
  cardsGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
  },
  card: {
    width: '48%',
    backgroundColor: '#fff',
    borderRadius: 12,
    padding: 14,
    marginBottom: 12,
    borderWidth: 1,
    borderColor: '#e5e7eb',
  },
  iconCircle: {
    width: 38,
    height: 38,
    borderRadius: 19,
    backgroundColor: '#dcfce7',
    justifyContent: 'center',
    alignItems: 'center',
    marginBottom: 10,
  },
  iconText: {
    fontSize: 17,
    fontWeight: '800',
    color: '#16a34a',
  },
  cardTitle: {
    fontSize: 13,
    color: '#374151',
  },
  cardValue: {
    marginTop: 4,
    fontSize: 17,
    fontWeight: '700',
    color: '#111827',
  },
  meetingPanel: {
    marginTop: 8,
  },
  sectionTitle: {
    fontSize: 18,
    fontWeight: '700',
    color: '#111827',
    marginBottom: 10,
  },
  primaryButton: {
    backgroundColor: '#16a34a',
    borderRadius: 10,
    paddingVertical: 14,
    paddingHorizontal: 16,
    marginBottom: 10,
  },
  primaryButtonText: {
    color: '#fff',
    fontSize: 16,
    fontWeight: '800',
    textAlign: 'center',
  },
  buttonSubtext: {
    color: '#dcfce7',
    fontSize: 12,
    textAlign: 'center',
    marginTop: 4,
  },
  secondaryButton: {
    borderWidth: 1,
    borderColor: '#16a34a',
    borderRadius: 10,
    paddingVertical: 13,
    paddingHorizontal: 16,
    marginBottom: 10,
  },
  secondaryButtonText: {
    color: '#16a34a',
    fontSize: 14,
    fontWeight: '700',
    textAlign: 'center',
  },
  activityContainer: {
    marginTop: 12,
  },
  statusBox: {
    borderWidth: 1,
    borderColor: '#e5e7eb',
    borderRadius: 12,
    padding: 14,
  },
  statusText: {
    fontSize: 13,
    color: '#374151',
    marginBottom: 5,
  },
  navigationSection: {
    marginTop: 22,
  },
  actionButton: {
    backgroundColor: '#16a34a',
    borderRadius: 10,
    paddingVertical: 14,
    paddingHorizontal: 16,
    marginBottom: 10,
  },
  actionButtonText: {
    color: '#fff',
    fontSize: 15,
    fontWeight: '700',
    textAlign: 'center',
  },
  groupManagementButton: {
    marginTop: 18,
    borderRadius: 12,
    paddingVertical: 16,
    paddingHorizontal: 16,
    backgroundColor: '#166534',
  },
  groupManagementButtonTitle: {
    color: '#ffffff',
    fontSize: 16,
    fontWeight: '800',
    textAlign: 'center',
  },
  groupManagementButtonSubtitle: {
    color: '#dcfce7',
    fontSize: 12,
    lineHeight: 18,
    textAlign: 'center',
    marginTop: 5,
  },
});
