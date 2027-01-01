
import React, { useEffect, useRef, useState } from 'react';
import {
  AppState,
  AppStateStatus,
  Alert,
  InteractionManager,
  Linking,
  Platform,
  Pressable,
  SafeAreaView,
  ScrollView,
  StatusBar,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  createNavigationContainerRef,
  NavigationContainer,
  NavigationState,
  PartialState,
} from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';

import PreAppAuthorizationScreen from './src/screens/PreAppAuthorizationScreen';
import HomeScreen from './src/screens/HomeScreen';
import ConstitutionScreen from './src/screens/ConstitutionScreen';
import SetupRulesScreen from './src/screens/SetupRulesScreen';
import GroupManagementScreen from './src/screens/GroupManagementScreen';
import AddMembersScreen from './src/screens/AddMembersScreen';
import NewMeetingScreen from './src/screens/NewMeetingScreen';
import PreviousMeetingReviewScreen from './src/screens/PreviousMeetingReviewScreen';
import CloseMeetingScreen from './src/screens/CloseMeetingScreen';
import RollCallScreen from './src/screens/RollCallScreen';
import FinancialTransactionsScreen from './src/screens/FinancialTransactionsScreen';
import SavingsScreen from './src/screens/SavingsScreen';
import LoanDisbursementScreen from './src/screens/LoanDisbursementScreen';
import FinesScreen from './src/screens/FinesScreen';
import InsuranceScreen from './src/screens/InsuranceScreen';
import ExternalFundsScreen from './src/screens/ExternalFundsScreen';
import OtherIncomeScreen from './src/screens/OtherIncomeScreen';
import RepayExternalScreen from './src/screens/RepayExternalScreen';
import LoanRepaymentScreen from './src/screens/LoanRepaymentScreen';
import LoansScreen from './src/screens/LoansScreen';
import SavingsLoansOverviewScreen from './src/screens/SavingsLoansOverviewScreen';
import MiscellaneousExpenseScreen from './src/screens/MiscellaneousExpenseScreen';
import ExpenditureScreen from './src/screens/ExpenditureScreen';
import MiscellaneousTransactionsScreen from './src/screens/MiscellaneousTransactionsScreen';
import BackupRestoreScreen from './src/screens/BackupRestoreScreen';
import CloudflareAdminSetupScreen from './src/screens/CloudflareAdminSetupScreen';
import CloudflarePassbookSyncScreen from './src/screens/CloudflarePassbookSyncScreen';
import OnboardingScreen from './src/screens/OnboardingScreen';
import ExistingGroupOnboardingScreen from './src/screens/ExistingGroupOnboardingScreen';
import HistoricalRecordsScreen from './src/screens/HistoricalRecordsScreen';
import HistoricalMigrationScreen from './src/screens/HistoricalMigrationScreen';
import HistoricalMigrationReviewScreen from './src/screens/HistoricalMigrationReviewScreen';
import ManualFundEntriesScreen from './src/screens/ManualFundEntriesScreen';
import ShareOutCalculationScreen from './src/screens/ShareOutCalculationScreen';
import ProfitPerShareScreen from './src/screens/ProfitPerShareScreen';
import SyncStatusBar from './src/components/SyncStatusBar';
import { startAutoSync } from './src/services/passbookSync';
import RotatingFundScreen from './src/screens/RotatingFundScreen';
import MemberPassbookLoginScreen from './src/screens/MemberPassbookLoginScreen';
import MemberPassbookScreen from './src/screens/MemberPassbookScreen';
import RemoteMemberRegistrationScreen from './src/screens/RemoteMemberRegistrationScreen';
import PendingRegistrationsScreen from './src/screens/PendingRegistrationsScreen';
import CloudHomeScreen from './src/screens/CloudHomeScreen';
import CloudRecoveryScreen from './src/screens/CloudRecoveryScreen';
import CloudBackupScreen from './src/screens/CloudBackupScreen';
import GroupSettingsScreen from './src/screens/GroupSettingsScreen';
import SupervisorSettingsScreen from './src/screens/SupervisorSettingsScreen';
import SupportAccessLogScreen from './src/screens/SupportAccessLogScreen';
import SupervisorLoginScreen from './src/screens/SupervisorLoginScreen';
import SupervisorDashboardScreen from './src/screens/SupervisorDashboardScreen';
import GroupAnnouncementScreen from './src/services/GroupAnnouncementScreen';
import BroadcastScreen from './src/screens/BroadcastScreen';
import { DATA_STORAGE_NOTICE } from './src/config/legal';
import SubscriptionGate from './src/subscription/SubscriptionGate';

const SUPPORT_ADMIN_URL = 'https://ebadsave-vsla-cloudflare.info-ebadsave.workers.dev/support-admin';

export type RootStackParamList = {
  Onboarding: undefined;
  Welcome: undefined;
  CreateGroupStart: undefined;
  PersonalAccount: undefined;
  PersonalLogin: undefined;
  RemoteRegistration: undefined;
  PendingRegistrations: undefined;
  GroupAnnouncement: { groupId: number };
  Broadcast: undefined;
  ExistingGroupOnboarding: { groupId: number };
  HistoricalRecords: { groupId: number; executiveMemberId: number };
  HistoricalMigration: { groupId: number; executiveMemberId: number };
  HistoricalMigrationReview: { groupId: number; executiveMemberId: number };
  ManualFundEntries: { groupId: number; executiveMemberId?: number; meetingId?: number };
  ShareOutCalculation: { groupId: number; executiveMemberId: number };
  ProfitPerShare: { groupId: number; executiveMemberId: number };
  RotatingFund: { groupId: number; executiveMemberId?: number; currency?: string };
  PreAppAuthorization: undefined;
  Home: undefined;
  Constitution: undefined;
  BackupRestore: undefined;
  CloudHome: undefined;
  CloudRecovery: undefined;
  CloudBackup: undefined;
  CloudflareAdminSetup: undefined;
  CloudflarePassbookSync: undefined;
  MemberPassbookLogin: undefined;
  MemberPassbook: undefined;
  SetupRules: { groupId: number };
  GroupSettings: { groupId: number };
  SupervisorSettings: { groupId: number };
  SupportAccessLog: { groupId: number };
  SupervisorLogin: undefined;
  SupervisorDashboard: undefined;
  GroupManagement: { groupId: number; executiveMemberId: number };
  AddMembers: { groupId: number };
  NewMeeting: { groupId: number; executiveMemberId: number };
  PreviousMeetingReview: { groupId: number; executiveMemberId: number; meetingId: number };
  CloseMeeting: { groupId: number; executiveMemberId: number; meetingId: number };
  MeetingRollCall: { groupId: number; meetingId: number; executiveMemberId: number };
  FinancialTransactions: {
    groupId: number;
    meetingId: number;
    executiveMemberId?: number;
    currency?: string;
  };
  Savings: { groupId: number; executiveMemberId: number; meetingId: number };
  LoanDisbursement: {
    groupId: number;
    meetingId: number;
    executiveMemberId?: number;
    currency?: string;
  };
  Fines: { groupId: number; executiveMemberId: number };
  Insurance: { groupId: number; executiveMemberId: number };
  ExternalFunds: { groupId: number; executiveMemberId: number };
  OtherIncome: { groupId: number; executiveMemberId?: number; currency?: string };
  Donations: { groupId: number; executiveMemberId?: number; currency?: string };
  RepayExternal: { groupId: number; executiveMemberId?: number; currency?: string };
  Repayment: { groupId: number; executiveMemberId: number };
  Loans: { groupId: number; executiveMemberId: number };
  SavingsLoansOverview: { groupId: number; executiveMemberId?: number; currency?: string };
  MiscellaneousExpense: { groupId: number; executiveMemberId: number };
  Expenditure: { groupId: number; meetingId: number };
  MiscellaneousTransactions: {
    groupId: number;
    executiveMemberId: number;
    currency?: string;
  };
};

const Stack = createNativeStackNavigator<RootStackParamList>();
const navigationRef = createNavigationContainerRef<RootStackParamList>();

const NAVIGATION_STATE_KEY = '@ebadsave/navigation-state/v2';
const LAST_ACTIVE_AT_KEY = '@ebadsave/last-active-at/v1';
const SESSION_TIMEOUT_MS = 24 * 60 * 60 * 1000;

const AUTH_REQUIRED_STATE = {
  index: 0,
  routes: [{ name: 'PreAppAuthorization' }],
} as unknown as NavigationState;

function normalizeSavedNavigationState(
  state: any,
): NavigationState | PartialState<NavigationState> {
  if (!state || !Array.isArray(state.routes) || state.routes.length === 0) {
    return state;
  }

  const routes = [...state.routes];
  const hasOnboarding = routes.some((route: any) => route.name === 'Onboarding');
  const hasWelcome = routes.some((route: any) => route.name === 'Welcome');

  if (hasOnboarding && hasWelcome) {
    return state;
  }

  const homeIndex = routes.findIndex((route: any) => route.name === 'Home');

  if (homeIndex >= 0) {
    const prefix: any[] = [];

    if (!hasOnboarding) {
      prefix.push({ name: 'Onboarding' });
    }

    if (!hasWelcome) {
      prefix.push({ name: 'Welcome' });
    }

    routes.splice(homeIndex, 0, ...prefix);

    return {
      ...state,
      index: Math.min(
        routes.length - 1,
        (typeof state.index === 'number' ? state.index : homeIndex) + prefix.length,
      ),
      routes,
    } as NavigationState;
  }

  const workingScreen = routes.some((route: any) =>
    [
      'GroupManagement',
      'AddMembers',
      'NewMeeting',
      'CloseMeeting',
      'MeetingRollCall',
      'FinancialTransactions',
      'Savings',
      'LoanDisbursement',
      'Fines',
      'Insurance',
      'ExternalFunds',
      'OtherIncome',
      'Donations',
      'RepayExternal',
      'Repayment',
      'Loans',
      'MiscellaneousExpense',
      'Expenditure',
      'MiscellaneousTransactions',
      'SetupRules',
      'GroupSettings',
      'SupervisorSettings',
      'SupportAccessLog',
    ].includes(route.name),
  );

  if (workingScreen && !hasOnboarding && !hasWelcome) {
    return {
      ...state,
      index: (typeof state.index === 'number' ? state.index : routes.length - 1) + 3,
      routes: [
        { name: 'Onboarding' },
        { name: 'Welcome' },
        { name: 'Home' },
        ...routes,
      ],
    } as NavigationState;
  }

  return state;
}

// The options are scrollable and centred when they fit, so every button
// (including the administrator ones at the bottom) is reachable on small phones.
function WelcomeScreen({ navigation }: { navigation: any }) {
  return (
    <SafeAreaView style={welcomeStyles.safe}>
      <ScrollView
        contentContainerStyle={welcomeStyles.scrollContent}
        showsVerticalScrollIndicator={false}
      >
        <Pressable
          style={welcomeStyles.header}
          delayLongPress={5000}
          onLongPress={() => {
            Linking.openURL(SUPPORT_ADMIN_URL).catch(() =>
              Alert.alert(
                'Unable to open Support',
                'Check your internet connection and try again.',
              ),
            );
          }}
          accessibilityRole="button"
          accessibilityLabel="Ebadsave VSLA logo and app title"
          accessibilityHint="Restricted App Owner access. Press and hold the Ebadsave title area for five seconds."
        >
          <Text style={welcomeStyles.title}>Ebadsave VSLA</Text>
          <Text style={welcomeStyles.subtitle}>Save together, grow together</Text>
        </Pressable>

        <Text style={welcomeStyles.heading}>Welcome</Text>
        <Text style={welcomeStyles.instruction}>Choose how you want to continue.</Text>

        <Pressable
          style={welcomeStyles.primaryButton}
          onPress={() => navigation.navigate('PreAppAuthorization')}
        >
          <Text style={welcomeStyles.primaryText}>1. Group login</Text>
        </Pressable>

        <Pressable
          style={welcomeStyles.primaryButton}
          onPress={() => navigation.navigate('CreateGroupStart')}
        >
          <Text style={welcomeStyles.primaryText}>2. Create new group</Text>
        </Pressable>

        <Pressable
          style={welcomeStyles.secondaryButton}
          onPress={() => navigation.navigate('MemberPassbookLogin')}
        >
          <Text style={welcomeStyles.secondaryText}>3. Member login (personal passbook)</Text>
        </Pressable>

        <Pressable
          style={welcomeStyles.secondaryButton}
          onPress={() => navigation.navigate('RemoteRegistration')}
        >
          <Text style={welcomeStyles.secondaryText}>4. Register remotely (new member)</Text>
        </Pressable>

        <Pressable
          style={welcomeStyles.secondaryButton}
          onPress={() => navigation.navigate('SupervisorLogin')}
        >
          <Text style={welcomeStyles.secondaryText}>Supervisor Login</Text>
        </Pressable>

        <Pressable
          style={welcomeStyles.secondaryButton}
          onPress={() => navigation.navigate('CloudflareAdminSetup')}
        >
          <Text style={welcomeStyles.secondaryText}>Set up this group’s administrator</Text>
        </Pressable>

        <Pressable
          style={welcomeStyles.secondaryButton}
          onPress={() => navigation.navigate('PendingRegistrations')}
        >
          <Text style={welcomeStyles.secondaryText}>
            Administrator: Approve Pending Members
          </Text>
        </Pressable>

        <Pressable
          style={welcomeStyles.secondaryButton}
          onPress={() => navigation.navigate('CloudflarePassbookSync')}
        >
          <Text style={welcomeStyles.secondaryText}>
            Administrator: Sync Remote Passbooks
          </Text>
        </Pressable>

        <Text style={welcomeStyles.note}>
          Group login continues to require the group's pre-app authorization.
        </Text>
        <Text style={welcomeStyles.note}>{DATA_STORAGE_NOTICE}</Text>
      </ScrollView>
    </SafeAreaView>
  );
}

// Personal account / personal login use the member's group credentials
// (member number + the PIN set at registration), so both open the
// remote member passbook sign-in. This also covers older saved navigation
// states that still point at these route names.
function PersonalRedirectScreen({ navigation }: { navigation: any }) {
  useEffect(() => {
    navigation.replace('MemberPassbookLogin');
  }, [navigation]);

  return null;
}

function EntryFlowScreen({ route, navigation }: { route: any; navigation: any }) {
  const config: Record<string, {
    title: string;
    description: string;
    action: string;
    next?: string;
  }> = {
    CreateGroupStart: {
      title: 'Create new group',
      description:
        'Start group registration. The constitution opens only after you choose Continue.',
      action: 'CONTINUE TO GROUP REGISTRATION',
      next: 'Constitution',
    },
  };

  const item = config[route.name] || config.CreateGroupStart;

  return (
    <SafeAreaView style={welcomeStyles.safe}>
      <ScrollView contentContainerStyle={welcomeStyles.scrollContent}>
        <View style={welcomeStyles.header}>
          <Text style={welcomeStyles.title}>Ebadsave VSLA</Text>
          <Text style={welcomeStyles.subtitle}>Save together, grow together</Text>
        </View>

        <Text style={welcomeStyles.heading}>{item.title}</Text>
        <Text style={welcomeStyles.instruction}>{item.description}</Text>

        {item.next ? (
          <Pressable
            style={welcomeStyles.primaryButton}
            onPress={() => navigation.navigate(item.next as string)}
          >
            <Text style={welcomeStyles.primaryText}>{item.action}</Text>
          </Pressable>
        ) : null}

        <Pressable
          style={welcomeStyles.secondaryButton}
          onPress={() => navigation.navigate('Welcome')}
        >
          <Text style={welcomeStyles.secondaryText}>Back to options</Text>
        </Pressable>
      </ScrollView>
    </SafeAreaView>
  );
}

const welcomeStyles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: '#f8fafc' },
  scrollContent: {
    flexGrow: 1,
    paddingHorizontal: 24,
    paddingTop: 28 + (Platform.OS === 'android' ? StatusBar.currentHeight ?? 0 : 0),
    paddingBottom: 28,
    justifyContent: 'center',
  },
  header: { alignItems: 'center', marginBottom: 28 },
  title: { color: '#16a34a', fontSize: 30, fontWeight: '800' },
  subtitle: { color: '#475569', fontSize: 14, marginTop: 6 },
  heading: { color: '#0f172a', fontSize: 24, fontWeight: '700', marginBottom: 8 },
  instruction: { color: '#475569', fontSize: 15, marginBottom: 22 },
  primaryButton: {
    backgroundColor: '#16a34a',
    borderRadius: 12,
    paddingVertical: 17,
    paddingHorizontal: 16,
    marginBottom: 13,
  },
  primaryText: { color: '#ffffff', textAlign: 'center', fontSize: 16, fontWeight: '700' },
  secondaryButton: {
    backgroundColor: '#ffffff',
    borderColor: '#16a34a',
    borderWidth: 1.5,
    borderRadius: 12,
    paddingVertical: 16,
    paddingHorizontal: 16,
    marginBottom: 13,
  },
  secondaryText: { color: '#166534', textAlign: 'center', fontSize: 16, fontWeight: '700' },
  note: { color: '#64748b', textAlign: 'center', fontSize: 12, marginTop: 12, lineHeight: 18 },
});

export default function App() {
  const [initialNavigationState, setInitialNavigationState] = useState<
    NavigationState | PartialState<NavigationState> | undefined
  >(undefined);

  const [navigationStateLoaded, setNavigationStateLoaded] = useState(false);
  const lastActiveRef = useRef<number>(0);
  const appWasBackgroundedRef = useRef(false);
  const navigationSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingNavigationStateRef = useRef<NavigationState | undefined>(undefined);

  useEffect(() => {
    const task = InteractionManager.runAfterInteractions(() => {
      void import('./src/services/backupBackground')
        .then(({ initializeAutomaticBackupTask }) =>
          initializeAutomaticBackupTask(),
        )
        .catch((error: unknown) => {
          console.warn('Automatic backup initialization unavailable:', error);
        });
    });

    return () => task.cancel();
  }, []);

  const [routeName, setRouteName] = useState<string | undefined>(undefined);
  useEffect(() => startAutoSync(), []);

  useEffect(() => {
    let mounted = true;

    const restore = async () => {
      try {
        const [savedState, savedLastActive] = await Promise.all([
          AsyncStorage.getItem(NAVIGATION_STATE_KEY),
          AsyncStorage.getItem(LAST_ACTIVE_AT_KEY),
        ]);

        const lastActive = savedLastActive ? Number(savedLastActive) : 0;
        const hasSavedState = Boolean(savedState);

        const sessionExpired =
          hasSavedState &&
          (!Number.isFinite(lastActive) ||
            lastActive <= 0 ||
            Date.now() - lastActive >= SESSION_TIMEOUT_MS);

        if (!mounted) return;

        if (sessionExpired) {
          setInitialNavigationState(AUTH_REQUIRED_STATE);
          await AsyncStorage.removeItem(NAVIGATION_STATE_KEY);
        } else if (savedState) {
          try {
            const parsed = JSON.parse(savedState);

            if (
              parsed &&
              typeof parsed === 'object' &&
              Array.isArray(parsed.routes) &&
              parsed.routes.length > 0
            ) {
              setInitialNavigationState(
                normalizeSavedNavigationState(parsed),
              );
            }
          } catch (parseError) {
            console.warn('Saved navigation state was invalid:', parseError);
            await AsyncStorage.removeItem(NAVIGATION_STATE_KEY);
          }
        }

        lastActiveRef.current = Date.now();
        await AsyncStorage.setItem(
          LAST_ACTIVE_AT_KEY,
          String(lastActiveRef.current),
        );
      } catch (error) {
        console.warn('Could not restore navigation/session state:', error);
      } finally {
        if (mounted) setNavigationStateLoaded(true);
      }
    };

    void restore();

    return () => {
      mounted = false;
    };
  }, []);

  const persistNavigationState = (state: NavigationState | undefined) => {
    if (!state) return;

    lastActiveRef.current = Date.now();
    pendingNavigationStateRef.current = state;

    // Keep serialization and storage I/O out of the navigation transition.
    // Rapid route changes are coalesced into one persistence operation.
    if (navigationSaveTimerRef.current) clearTimeout(navigationSaveTimerRef.current);
    navigationSaveTimerRef.current = setTimeout(() => {
      navigationSaveTimerRef.current = null;
      const latestState = pendingNavigationStateRef.current;
      const activeAt = lastActiveRef.current;
      if (!latestState) return;
      void AsyncStorage.multiSet([
        [NAVIGATION_STATE_KEY, JSON.stringify(latestState)],
        [LAST_ACTIVE_AT_KEY, String(activeAt)],
      ]).catch((error) => console.warn('Could not save navigation state:', error));
    }, 350);
  };

  useEffect(() => {
    if (!navigationStateLoaded) return;

    const subscription = AppState.addEventListener(
      'change',
      (nextState: AppStateStatus) => {
        const now = Date.now();

        if (nextState === 'background' || nextState === 'inactive') {
          if (navigationSaveTimerRef.current) {
            clearTimeout(navigationSaveTimerRef.current);
            navigationSaveTimerRef.current = null;
          }
          const pendingState = pendingNavigationStateRef.current;
          if (pendingState) {
            void AsyncStorage.multiSet([
              [NAVIGATION_STATE_KEY, JSON.stringify(pendingState)],
              [LAST_ACTIVE_AT_KEY, String(lastActiveRef.current || now)],
            ]).catch((error) => console.warn('Could not save navigation state:', error));
          }
          // Do not update LAST_ACTIVE_AT here. Background time must count.
          appWasBackgroundedRef.current = true;
          return;
        }

        if (nextState === 'active' && appWasBackgroundedRef.current) {
          appWasBackgroundedRef.current = false;

          const lastActive = lastActiveRef.current;
          const expired =
            lastActive > 0 && now - lastActive >= SESSION_TIMEOUT_MS;

          if (expired && navigationRef.isReady()) {
            navigationRef.resetRoot(AUTH_REQUIRED_STATE);

            void AsyncStorage.removeItem(NAVIGATION_STATE_KEY).catch(
              (error) =>
                console.warn('Could not clear expired navigation state:', error),
            );
          }

          lastActiveRef.current = now;

          void AsyncStorage.setItem(
            LAST_ACTIVE_AT_KEY,
            String(now),
          ).catch((error) =>
            console.warn('Could not update app activity time:', error),
          );
        }
      },
    );

    return () => subscription.remove();
  }, [navigationStateLoaded]);

  if (!navigationStateLoaded) {
    return (
      <View
        style={{
          flex: 1,
          alignItems: 'center',
          justifyContent: 'center',
          backgroundColor: '#ffffff',
        }}
      >
        <Text style={{ color: '#16a34a', fontSize: 16, fontWeight: '600' }}>
          Restoring your last screen...
        </Text>
      </View>
    );
  }

  return (
    <SubscriptionGate>
    <View style={{ flex: 1 }}>
    <View style={{ flex: 1 }}>
    <NavigationContainer
      ref={navigationRef}
      initialState={initialNavigationState}
      onReady={() => setRouteName(navigationRef.getCurrentRoute()?.name)}
      onStateChange={(state) => {
        persistNavigationState(state);
        setRouteName(navigationRef.getCurrentRoute()?.name);
      }}
    >
      <Stack.Navigator
        id="RootStack"
        initialRouteName="Onboarding"
        screenOptions={{
          headerShown: false,
          animation: 'none',
          freezeOnBlur: true,
        }}
      >
        <Stack.Screen name="Onboarding" component={OnboardingScreen} />
        <Stack.Screen name="Welcome" component={WelcomeScreen} />
        <Stack.Screen name="CreateGroupStart" component={EntryFlowScreen} />
        <Stack.Screen name="PersonalAccount" component={PersonalRedirectScreen} />
        <Stack.Screen name="PersonalLogin" component={PersonalRedirectScreen} />
        <Stack.Screen name="RemoteRegistration" component={RemoteMemberRegistrationScreen} />
        <Stack.Screen
          name="PendingRegistrations"
          component={PendingRegistrationsScreen}
          options={{ headerShown: true, title: 'Pending members', headerTintColor: '#16a34a' }}
        />
        <Stack.Screen name="MemberPassbookLogin" component={MemberPassbookLoginScreen} />
        <Stack.Screen name="MemberPassbook" component={MemberPassbookScreen} />
        <Stack.Screen name="CloudflareAdminSetup" component={CloudflareAdminSetupScreen} />
        <Stack.Screen
          name="CloudflarePassbookSync"
          component={CloudflarePassbookSyncScreen}
          options={{ title: 'Remote Passbook Sync' }}
        />
        <Stack.Screen name="ExistingGroupOnboarding" component={ExistingGroupOnboardingScreen} />
        <Stack.Screen name="HistoricalRecords" component={HistoricalRecordsScreen} />
        <Stack.Screen name="HistoricalMigration" component={HistoricalMigrationScreen} />
        <Stack.Screen name="HistoricalMigrationReview" component={HistoricalMigrationReviewScreen} />
        <Stack.Screen name="ManualFundEntries" component={ManualFundEntriesScreen} />
        <Stack.Screen name="ShareOutCalculation" component={ShareOutCalculationScreen} />
        <Stack.Screen name="ProfitPerShare" component={ProfitPerShareScreen} options={{ title: 'Profit Per Share' }} />
        <Stack.Screen name="RotatingFund" component={RotatingFundScreen} options={{ title: 'Rotating Fund', headerTintColor: '#16a34a' }} />
        <Stack.Screen
          name="PreAppAuthorization"
          component={PreAppAuthorizationScreen}
          options={{
            headerShown: true,
            title: 'Group Authorization',
            headerBackVisible: true,
            headerTintColor: '#16a34a',
            headerStyle: { backgroundColor: '#ffffff' },
            headerTitleStyle: { fontWeight: '700' },
          }}
        />
        <Stack.Screen name="Home" component={HomeScreen} />
        <Stack.Screen name="Constitution" component={ConstitutionScreen} />
        <Stack.Screen name="BackupRestore" component={BackupRestoreScreen} />
        <Stack.Screen name="CloudHome" component={CloudHomeScreen} />
        <Stack.Screen name="CloudRecovery" component={CloudRecoveryScreen} />
        <Stack.Screen name="CloudBackup" component={CloudBackupScreen} />
        <Stack.Screen name="SetupRules" component={SetupRulesScreen} />
        <Stack.Screen name="GroupSettings" component={GroupSettingsScreen} />
        <Stack.Screen name="SupervisorSettings" component={SupervisorSettingsScreen} />
        <Stack.Screen name="SupportAccessLog" component={SupportAccessLogScreen} />
        <Stack.Screen name="SupervisorLogin" component={SupervisorLoginScreen} />
        <Stack.Screen name="SupervisorDashboard" component={SupervisorDashboardScreen} />
        <Stack.Screen name="GroupManagement" component={GroupManagementScreen} />
        <Stack.Screen name="AddMembers" component={AddMembersScreen} />
        <Stack.Screen name="GroupAnnouncement" component={GroupAnnouncementScreen} />
        <Stack.Screen name="Broadcast" component={BroadcastScreen} />
        <Stack.Screen name="NewMeeting" component={NewMeetingScreen} />
        <Stack.Screen name="PreviousMeetingReview" component={PreviousMeetingReviewScreen} options={{ title: 'Review Previous Meeting', headerTintColor: '#16a34a' }} />
        <Stack.Screen name="CloseMeeting" component={CloseMeetingScreen} />
        <Stack.Screen name="MeetingRollCall" component={RollCallScreen} />
        <Stack.Screen name="FinancialTransactions" component={FinancialTransactionsScreen} />
        <Stack.Screen name="Savings" component={SavingsScreen} />
        <Stack.Screen name="LoanDisbursement" component={LoanDisbursementScreen} />
        <Stack.Screen name="Fines" component={FinesScreen} />
        <Stack.Screen name="Insurance" component={InsuranceScreen} />
        <Stack.Screen name="ExternalFunds" component={ExternalFundsScreen} />
        <Stack.Screen name="OtherIncome" component={OtherIncomeScreen} />
        <Stack.Screen name="Donations" component={OtherIncomeScreen} />
        <Stack.Screen name="RepayExternal" component={RepayExternalScreen} />
        <Stack.Screen name="Repayment" component={LoanRepaymentScreen} />
        <Stack.Screen name="Loans" component={LoansScreen} />
        <Stack.Screen name="SavingsLoansOverview" component={SavingsLoansOverviewScreen} options={{ title: 'Savings & Loans', headerTintColor: '#16a34a' }} />
        <Stack.Screen name="MiscellaneousExpense" component={MiscellaneousExpenseScreen} />
        <Stack.Screen name="Expenditure" component={ExpenditureScreen} />
        <Stack.Screen
          name="MiscellaneousTransactions"
          component={MiscellaneousTransactionsScreen}
          options={{ title: 'Miscellaneous Transactions' }}
        />
      </Stack.Navigator>
    </NavigationContainer>
    </View>
    <SyncStatusBar routeName={routeName} />
    </View>
    </SubscriptionGate>
  );
}

