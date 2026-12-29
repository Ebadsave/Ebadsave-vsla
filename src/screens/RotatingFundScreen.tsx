import React, { useCallback, useMemo, useState } from 'react';
import { Alert, SafeAreaView, ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { getAppDatabase, getMembersByGroupId, getOpenMeeting, type MemberRecord } from '../database/database';
import BackButton from '../components/BackButton';

type Props = { navigation: any; route: { params: { groupId: number; executiveMemberId?: number; currency?: string } } };
type Settings = { base_amount: number; payout_timing: 'same_day' | 'next_meeting'; winners_per_meeting: number; contribution_frequency: 'per_meeting'|'monthly'; fine_amount: number };
type Cycle = { id: number; cycle_number: number; base_amount: number; payout_timing: 'same_day'|'next_meeting'; winners_per_meeting: number; contribution_frequency: 'per_meeting'|'monthly'; fine_amount: number; status: 'ACTIVE'|'COMPLETED'; started_at: string };
type Participant = { member_id: number; full_name: string; member_number: string; status: 'ACTIVE'|'OPT_OUT_REQUESTED' };
type Pot = { id: number; cycle_id?: number | null; member_id: number; full_name: string; member_number: string; base_pot: number; topup_total: number; selected_at: string; payout_status: string; paid_at: string | null; meeting_number: number; winner_status: string; ticket_no?: string | null; signature_name?: string | null };
type Topup = { id: number; pot_id: number; giver_member_id: number; giver_name: string; amount: number; refunded_amount: number; refunded_at: string | null; winner_name: string; created_at: string; ticket_no?:string|null; signature_name?:string|null; refund_ticket_no?:string|null; refund_signature_name?:string|null };
type Fine = { id: number; member_id: number; full_name: string; member_number: string; period_key: string; amount: number; ticket_no: string; status: string; created_at: string };
type PaymentRow = { id:number; member_id:number; full_name:string; member_number:string; payment_type:string; amount:number; ticket_no:string; signature_name:string; paid_at:string; period_key:string };
type LoanTicket = { id: number; ticket_no?: string | null; member_id: number; full_name: string; member_number: string; principal_amount: number; issue_date: string; due_date: string; status: string };
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`; };
const monthKey = () => today().slice(0, 7);

export default function RotatingFundScreen({ navigation, route }: Props) {
  const { groupId } = route.params;
  const currency = route.params.currency || 'UGX';
  const [settings, setSettings] = useState<Settings | null>(null);
  const [cycle, setCycle] = useState<Cycle | null>(null);
  const [base, setBase] = useState('');
  const [timing, setTiming] = useState<'same_day'|'next_meeting'>('same_day');
  const [winners, setWinners] = useState(1);
  const [frequency, setFrequency] = useState<'per_meeting'|'monthly'>('per_meeting');
  const [fineAmount, setFineAmount] = useState('');
  const [members, setMembers] = useState<MemberRecord[]>([]);
  const [selectedMembers, setSelectedMembers] = useState<number[]>([]);
  const [participants, setParticipants] = useState<Participant[]>([]);
  const [meeting, setMeeting] = useState<any>(null);
  const [eligible, setEligible] = useState<MemberRecord[]>([]);
  const [pots, setPots] = useState<Pot[]>([]);
  const [topups, setTopups] = useState<Topup[]>([]);
  const [fines, setFines] = useState<Fine[]>([]);
  const [payments, setPayments] = useState<PaymentRow[]>([]);
  const [loanTickets, setLoanTickets] = useState<LoanTicket[]>([]);
  const [selectedPot, setSelectedPot] = useState<number|null>(null);
  const [giver, setGiver] = useState<number|null>(null);
  const [topupAmount, setTopupAmount] = useState('');
  const [topupSignature, setTopupSignature] = useState('');
  const [refundSignature, setRefundSignature] = useState('');
  const [refundAmounts, setRefundAmounts] = useState<Record<number,string>>({});
  const [paymentMember, setPaymentMember] = useState<number|null>(null);
  const [paymentType, setPaymentType] = useState<'CONTRIBUTION'|'FINE'>('CONTRIBUTION');
  const [paymentAmount, setPaymentAmount] = useState('');
  const [signatureName, setSignatureName] = useState('');
  const [winnerSignature, setWinnerSignature] = useState('');
  const [loading, setLoading] = useState(true);
  const [spinning, setSpinning] = useState(false);
  const [winnerLabel, setWinnerLabel] = useState('');

  const periodKey = useMemo(() => frequency === 'monthly' ? monthKey() : (meeting ? `MEETING-${meeting.id}` : `MEETING-${today()}`), [frequency, meeting]);
  const money = (n:number) => `${currency} ${Number(n||0).toLocaleString()}`;

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const db = await getAppDatabase();
      const [config, activeCycle, people, openMeeting] = await Promise.all([
        db.getFirstAsync<Settings>('SELECT base_amount, payout_timing, winners_per_meeting, contribution_frequency, fine_amount FROM rotating_fund_settings WHERE group_id = ?', groupId),
        db.getFirstAsync<Cycle>(`SELECT * FROM rotating_fund_cycles WHERE group_id=? AND status='ACTIVE' ORDER BY id DESC LIMIT 1`, groupId),
        getMembersByGroupId(groupId), getOpenMeeting(groupId),
      ]);
      setSettings(config || null); setCycle(activeCycle || null); setMembers(people); setMeeting(openMeeting);
      if (config) { setBase(String(config.base_amount)); setTiming(config.payout_timing); setWinners(config.winners_per_meeting); setFrequency(config.contribution_frequency); setFineAmount(String(config.fine_amount)); }
      let enrolled: Participant[] = [];
      if (activeCycle) {
        setBase(String(activeCycle.base_amount)); setTiming(activeCycle.payout_timing); setWinners(activeCycle.winners_per_meeting);
        setFrequency(activeCycle.contribution_frequency); setFineAmount(String(activeCycle.fine_amount));
        enrolled = await db.getAllAsync<Participant>(`SELECT rp.member_id,m.full_name,m.member_number,rp.status FROM rotating_fund_participants rp JOIN members m ON m.id=rp.member_id WHERE rp.cycle_id=? ORDER BY m.full_name`, activeCycle.id);
        setParticipants(enrolled);
      } else {
        setParticipants([]);
        setSelectedMembers((old) => old.filter(id => people.some(m => m.id === id)));
      }
      const cycleId = activeCycle?.id;
      const p = await db.getAllAsync<Pot>(`SELECT p.*,m.full_name,m.member_number,gm.meeting_number FROM rotating_fund_pots p JOIN members m ON m.id=p.member_id JOIN group_meetings gm ON gm.id=p.meeting_id WHERE p.group_id=? ORDER BY p.id DESC`, groupId);
      setPots(p);
      const t = await db.getAllAsync<Topup>(`SELECT t.*,giver.full_name AS giver_name,winner.full_name AS winner_name FROM rotating_fund_topups t JOIN members giver ON giver.id=t.giver_member_id JOIN rotating_fund_pots p ON p.id=t.pot_id JOIN members winner ON winner.id=p.member_id WHERE t.group_id=? ORDER BY t.id DESC`, groupId);
      setTopups(t);
      if (cycleId) {
        const f = await db.getAllAsync<Fine>(`SELECT rf.*,m.full_name,m.member_number FROM rotating_fund_fines rf JOIN members m ON m.id=rf.member_id WHERE rf.cycle_id=? ORDER BY rf.id DESC`, cycleId);
        setFines(f);
      } else setFines([]);
      if (cycleId) {
        const paymentRows = await db.getAllAsync<PaymentRow>(`SELECT rp.*,m.full_name,m.member_number FROM rotating_fund_payments rp JOIN members m ON m.id=rp.member_id WHERE rp.cycle_id=? ORDER BY rp.id DESC LIMIT 200`, cycleId);
        setPayments(paymentRows);
      } else setPayments([]);
      const loans = await db.getAllAsync<LoanTicket>(`SELECT lr.id,lr.ticket_no,lr.member_id,m.full_name,m.member_number,lr.principal_amount,lr.issue_date,lr.due_date,lr.status FROM loan_records lr JOIN members m ON m.id=lr.member_id WHERE lr.group_id=? ORDER BY lr.id DESC LIMIT 100`, groupId);
      setLoanTickets(loans);
      if (activeCycle && openMeeting) {
        const key = activeCycle.contribution_frequency === 'monthly' ? monthKey() : `MEETING-${openMeeting.id}`;
        const paid = await db.getAllAsync<{member_id:number}>(`SELECT member_id FROM rotating_fund_payments WHERE cycle_id=? AND period_key=? AND payment_type='CONTRIBUTION' GROUP BY member_id HAVING SUM(amount)>=?`, activeCycle.id, key, activeCycle.base_amount);
        const won = await db.getAllAsync<{member_id:number}>(`SELECT member_id FROM rotating_fund_pots WHERE group_id=? AND cycle_id=? AND winner_status<>'DECLINED'`, groupId, activeCycle.id);
        const declined = await db.getAllAsync<{member_id:number}>(`SELECT member_id FROM rotating_fund_declines WHERE cycle_id=? AND meeting_id=?`, activeCycle.id, openMeeting.id);
        const paidIds = new Set(paid.map(x=>Number(x.member_id)));
        const blocked = new Set([...won.map(x=>Number(x.member_id)), ...declined.map(x=>Number(x.member_id))]);
        const enrolledIds = new Set(enrolled.map(x=>Number(x.member_id)));
        setEligible(people.filter(m => enrolledIds.has(m.id) && paidIds.has(m.id) && !blocked.has(m.id)));
      } else setEligible([]);
    } catch (e:any) { Alert.alert('Rotating Fund', e?.message || 'Unable to load rotating fund.'); }
    finally { setLoading(false); }
  }, [groupId]);
  useFocusEffect(useCallback(() => { refresh(); }, [refresh]));

  const saveSettings = async () => {
    if (cycle?.status === 'ACTIVE') return Alert.alert('Rules locked','Rules cannot be edited until this rotating fund cycle is completed.');
    const amount = Number(base); const fine = Number(fineAmount || 0);
    if (!Number.isFinite(amount) || amount <= 0) return Alert.alert('Invalid amount','Enter a fixed base contribution greater than zero.');
    if (!Number.isFinite(fine) || fine < 0) return Alert.alert('Invalid fine','Enter zero or a positive fine amount.');
    try {
      const db = await getAppDatabase();
      await db.runAsync(`INSERT INTO rotating_fund_settings(group_id,base_amount,payout_timing,winners_per_meeting,contribution_frequency,fine_amount,updated_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(group_id) DO UPDATE SET base_amount=excluded.base_amount,payout_timing=excluded.payout_timing,winners_per_meeting=excluded.winners_per_meeting,contribution_frequency=excluded.contribution_frequency,fine_amount=excluded.fine_amount,updated_at=excluded.updated_at`, groupId, amount, timing, winners, frequency, fine, new Date().toISOString());
      setSettings({base_amount:amount,payout_timing:timing,winners_per_meeting:winners,contribution_frequency:frequency,fine_amount:fine});
      Alert.alert('Saved','Rules saved. Select participating members and start the cycle to lock them.');
    } catch(e:any) { Alert.alert('Unable to save',e?.message || 'Please try again.'); }
  };

  const startCycle = async () => {
    if (cycle?.status === 'ACTIVE') return;
    const amount=Number(base); const fine=Number(fineAmount||0);
    if (!Number.isFinite(amount)||amount<=0) return Alert.alert('Rules required','Save a valid fixed base amount first.');
    if (selectedMembers.length===0) return Alert.alert('Members required','Select at least one member who agrees to join this cycle.');
    if (selectedMembers.length < winners) return Alert.alert('Not enough members','The number of enrolled members must be at least the winners-per-meeting setting.');
    Alert.alert('Start Rotating Fund Cycle?',`${selectedMembers.length} members will be enrolled. The rules and member list will be locked until the cycle ends. A member who requests to opt out remains counted until completion.`,[
      {text:'Cancel',style:'cancel'}, {text:'START & LOCK CYCLE',onPress:async()=>{
        try {
          const db=await getAppDatabase();
          await db.withTransactionAsync(async()=>{
            await db.runAsync(`INSERT INTO rotating_fund_settings(group_id,base_amount,payout_timing,winners_per_meeting,contribution_frequency,fine_amount,updated_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(group_id) DO UPDATE SET base_amount=excluded.base_amount,payout_timing=excluded.payout_timing,winners_per_meeting=excluded.winners_per_meeting,contribution_frequency=excluded.contribution_frequency,fine_amount=excluded.fine_amount,updated_at=excluded.updated_at`,groupId,amount,timing,winners,frequency,fine,new Date().toISOString());
            const last=await db.getFirstAsync<{n:number}>(`SELECT COALESCE(MAX(cycle_number),0) AS n FROM rotating_fund_cycles WHERE group_id=?`,groupId);
            const inserted=await db.runAsync(`INSERT INTO rotating_fund_cycles(group_id,cycle_number,base_amount,payout_timing,winners_per_meeting,contribution_frequency,fine_amount,started_at,status) VALUES(?,?,?,?,?,?,?,?, 'ACTIVE')`,groupId,Number(last?.n||0)+1,amount,timing,winners,frequency,fine,new Date().toISOString());
            for (const memberId of selectedMembers) await db.runAsync(`INSERT INTO rotating_fund_participants(cycle_id,group_id,member_id,status,joined_at) VALUES(?,?,?,'ACTIVE',?)`,inserted.lastInsertRowId,groupId,memberId,new Date().toISOString());
          });
          await refresh(); Alert.alert('Cycle started','Rules and enrolment are now locked until the cycle is completed.');
        } catch(e:any){Alert.alert('Cycle not started',e?.message||'Please try again.');}
      }}
    ]);
  };

  const requestOptOut = async (memberId:number) => {
    if (!cycle) return;
    Alert.alert('Request to opt out?', 'This request will be recorded, but the member remains enrolled and counted until the current cycle is completed.',[
      {text:'Cancel',style:'cancel'}, {text:'Record request',onPress:async()=>{try{const db=await getAppDatabase();await db.runAsync(`UPDATE rotating_fund_participants SET status='OPT_OUT_REQUESTED',opt_out_requested_at=? WHERE cycle_id=? AND member_id=? AND status='ACTIVE'`,new Date().toISOString(),cycle.id,memberId);await refresh();}catch(e:any){Alert.alert('Not recorded',e?.message||'Please try again.');}}}
    ]);
  };

  const addPayment = async () => {
    if (!cycle || !paymentMember) return Alert.alert('Select member','Choose the member making this payment.');
    const amount=Number(paymentAmount);
    if (!Number.isFinite(amount)||amount<=0) return Alert.alert('Invalid amount','Enter an amount greater than zero.');
    if (!signatureName.trim()) return Alert.alert('Signature required','Enter the member name as their payment acknowledgement/signature.');
    if (paymentType==='CONTRIBUTION' && cycle.contribution_frequency==='per_meeting' && !meeting) return Alert.alert('Meeting required','Open a meeting before recording a per-meeting contribution.');
    try {
      const db=await getAppDatabase();
      let fineId:number|null=null; let key=periodKey;
      if (paymentType==='FINE') {
        const fine=await db.getFirstAsync<{id:number;amount:number;period_key:string;ticket_no:string;status:string}>(`SELECT id,amount,period_key,ticket_no,status FROM rotating_fund_fines WHERE cycle_id=? AND member_id=? AND status='UNPAID' ORDER BY id LIMIT 1`,cycle.id,paymentMember);
        if(!fine) throw new Error('This member has no unpaid rotating-fund fine.');
        if(amount < Number(fine.amount)) throw new Error(`Fine payment must be at least ${money(fine.amount)}.`);
        fineId=fine.id; key=fine.period_key;
        await db.withTransactionAsync(async()=>{
          const ticket=`RF-PAY-${Date.now()}-${paymentMember}`;
          await db.runAsync(`INSERT INTO rotating_fund_payments(cycle_id,group_id,member_id,meeting_id,period_key,payment_type,fine_id,amount,ticket_no,signature_name,paid_at) VALUES(?,?,?,?,?,'FINE',?,?,?,?,?)`,cycle.id,groupId,paymentMember,meeting?.id??null,key,fineId,amount,ticket,signatureName.trim(),new Date().toISOString());
          await db.runAsync(`UPDATE rotating_fund_fines SET status='PAID',paid_at=? WHERE id=? AND status='UNPAID'`,new Date().toISOString(),fineId);
        });
      } else {
        const ticket=`RF-PAY-${Date.now()}-${paymentMember}`;
        await db.runAsync(`INSERT INTO rotating_fund_payments(cycle_id,group_id,member_id,meeting_id,period_key,payment_type,fine_id,amount,ticket_no,signature_name,paid_at) VALUES(?,?,?,?,?,'CONTRIBUTION',NULL,?,?,?,?)`,cycle.id,groupId,paymentMember,meeting?.id??null,key,amount,ticket,signatureName.trim(),new Date().toISOString());
      }
      setPaymentAmount('');setSignatureName('');await refresh();
      Alert.alert('Payment recorded','Payment is saved as a permanent audit entry. Its ticket number and acknowledgement cannot be edited or deleted from this screen.');
    } catch(e:any){Alert.alert('Payment not recorded',e?.message||'Please try again.');}
  };

  const applyMissedContributionFines = async () => {
    if (!cycle || !meeting) return Alert.alert('Meeting required','Open a meeting before checking missed contributions.');
    if (cycle.fine_amount <= 0) return Alert.alert('No fine configured','This cycle has no missed-contribution fine.');
    try {
      const db=await getAppDatabase();
      const key=cycle.contribution_frequency==='monthly'?monthKey():`MEETING-${meeting.id}`;
      const unpaid=await db.getAllAsync<{member_id:number}>(`SELECT rp.member_id FROM rotating_fund_participants rp LEFT JOIN rotating_fund_payments pay ON pay.cycle_id=rp.cycle_id AND pay.member_id=rp.member_id AND pay.period_key=? AND pay.payment_type='CONTRIBUTION' WHERE rp.cycle_id=? GROUP BY rp.member_id HAVING COALESCE(SUM(pay.amount),0)<?`,key,cycle.id,cycle.base_amount);
      let created=0;
      for(const row of unpaid){const ticket=`RF-FINE-${cycle.id}-${row.member_id}-${key}`;const result=await db.runAsync(`INSERT OR IGNORE INTO rotating_fund_fines(cycle_id,group_id,member_id,meeting_id,period_key,amount,ticket_no,status,created_at) VALUES(?,?,?,?,?,?,?,'UNPAID',?)`,cycle.id,groupId,row.member_id,meeting.id,key,cycle.fine_amount,ticket,new Date().toISOString());created+=Number(result.changes||0);}
      await refresh();
      Alert.alert('Fine register updated',`${created} new fine ticket(s) issued. Existing tickets were not duplicated.`);
    } catch(e:any){Alert.alert('Unable to issue fines',e?.message||'Please try again.');}
  };

  const spin = async () => {
    if (!meeting) return Alert.alert('No open meeting','Open a meeting before selecting winners.');
    if (!cycle) return Alert.alert('Cycle not started','Start a rotating fund cycle first.');
    if (eligible.length === 0) return Alert.alert('No eligible members',`Enrolled members must each pay ${money(cycle.base_amount)} for ${cycle.contribution_frequency==='monthly'?'this month':'this meeting'} before entering the draw.`);
    const acceptedCount=pots.filter(p=>p.meeting_number===meeting.meeting_number && p.winner_status!=='DECLINED').length;
    if (acceptedCount >= cycle.winners_per_meeting) return Alert.alert('Winners complete','The configured number of winners has already been selected for this meeting.');
    setSpinning(true);setWinnerLabel('Spinning…');
    try {
      const db=await getAppDatabase();
      const key=cycle.contribution_frequency==='monthly'?monthKey():`MEETING-${meeting.id}`;
      // Apply one permanent fine to every enrolled member who missed this period's contribution.
      if (cycle.fine_amount>0) {
        const unpaid=await db.getAllAsync<{member_id:number}>(`SELECT rp.member_id FROM rotating_fund_participants rp LEFT JOIN rotating_fund_payments pay ON pay.cycle_id=rp.cycle_id AND pay.member_id=rp.member_id AND pay.period_key=? AND pay.payment_type='CONTRIBUTION' WHERE rp.cycle_id=? GROUP BY rp.member_id HAVING COALESCE(SUM(pay.amount),0)<?`,key,cycle.id,cycle.base_amount);
        for(const row of unpaid){const ticket=`RF-FINE-${cycle.id}-${row.member_id}-${key}`;await db.runAsync(`INSERT OR IGNORE INTO rotating_fund_fines(cycle_id,group_id,member_id,meeting_id,period_key,amount,ticket_no,status,created_at) VALUES(?,?,?,?,?,?,?,'UNPAID',?)`,cycle.id,groupId,row.member_id,meeting.id,key,cycle.fine_amount,ticket,new Date().toISOString());}
      }
      const payers=await db.getFirstAsync<{count:number}>(`SELECT COUNT(*) AS count FROM (SELECT member_id FROM rotating_fund_payments WHERE cycle_id=? AND period_key=? AND payment_type='CONTRIBUTION' GROUP BY member_id HAVING SUM(amount)>=?)`,cycle.id,key,cycle.base_amount);
      const basePot=(Number(payers?.count||0)*cycle.base_amount)/cycle.winners_per_meeting;
      if(basePot<cycle.base_amount) throw new Error(`There are not enough paid contributions to fund ${cycle.winners_per_meeting} equal winner pots. At least ${cycle.winners_per_meeting} full contributions are required.`);
      const chosen=eligible[Math.floor(Math.random()*eligible.length)];
      await new Promise<void>(resolve=>{let ticks=0;const timer=setInterval(()=>{setWinnerLabel(eligible[Math.floor(Math.random()*eligible.length)].full_name);ticks++;if(ticks>=16){clearInterval(timer);setWinnerLabel(chosen.full_name);resolve();}},85);});
      await db.runAsync(`INSERT INTO rotating_fund_pots(group_id,cycle_id,meeting_id,member_id,base_pot,selected_at,payout_status,winner_status,ticket_no) VALUES(?,?,?,?,?,?,?, 'TAKEN', ?)`,groupId,cycle.id,meeting.id,chosen.id,basePot,new Date().toISOString(),cycle.payout_timing==='same_day'?'DUE':'NEXT_MEETING',`RF-WIN-${cycle.id}-${meeting.id}-${chosen.id}`);
      await refresh();
      Alert.alert('Winner selected',`${chosen.full_name} (${chosen.member_number})\nBase pot: ${money(basePot)}\nIf the member declines this payout today, use “Decline & Re-spin”. They will be excluded from this meeting only and may enter again next meeting.`);
    } catch(e:any){Alert.alert('Spin not completed',e?.message||'Please try again.');}
    finally{setSpinning(false);}
  };

  const declineWinner = async (pot:Pot) => {
    if(!cycle||!meeting||pot.meeting_number!==meeting.meeting_number) return Alert.alert('Not available','Only a winner selected for the current meeting can decline this meeting’s payout.');
    Alert.alert('Decline this meeting’s payout?',`${pot.full_name} will not be drawn again during this meeting. The member can become eligible again at the next meeting, after paying the required contribution.`,[
      {text:'Cancel',style:'cancel'}, {text:'DECLINE & ALLOW RE-SPIN',style:'destructive',onPress:async()=>{try{const db=await getAppDatabase();const ticket=`RF-DECLINE-${cycle.id}-${meeting.id}-${pot.member_id}`;await db.withTransactionAsync(async()=>{await db.runAsync(`INSERT INTO rotating_fund_declines(cycle_id,group_id,meeting_id,member_id,ticket_no,reason,declined_at) VALUES(?,?,?,?,?,'Declined payout for this meeting',?)`,cycle.id,groupId,meeting.id,pot.member_id,ticket,new Date().toISOString());await db.runAsync(`UPDATE rotating_fund_pots SET winner_status='DECLINED',payout_status='DECLINED' WHERE id=? AND group_id=?`,pot.id,groupId);});await refresh();Alert.alert('Decline recorded',`${pot.full_name} is removed from this meeting’s draw only. Spin again for the next winner.`);}catch(e:any){Alert.alert('Decline not recorded',e?.message||'Please try again.');}}}
    ]);
  };

  const addTopup = async () => {
    const amount=Number(topupAmount);
    if (!selectedPot || !giver) return Alert.alert('Select details','Choose a winner and the member giving the top-up.');
    if (!Number.isFinite(amount)||amount<=0) return Alert.alert('Invalid amount','Enter an amount greater than zero.');
    if (!topupSignature.trim()) return Alert.alert('Giver acknowledgement required','Enter the giver’s name as acknowledgement of this top-up.');
    try {
      const db=await getAppDatabase();
      const winner=await db.getFirstAsync<{member_id:number;payout_status:string;winner_status:string}>('SELECT member_id,payout_status,winner_status FROM rotating_fund_pots WHERE id=? AND group_id=?',selectedPot,groupId);
      if (!winner || winner.winner_status==='DECLINED') throw new Error('Selected winner is no longer available for top-ups.');
      if (winner.payout_status==='PAID') throw new Error('This winner has already been paid. Top-ups are closed for this pot.');
      if (Number(winner.member_id)===giver) throw new Error('A winner cannot give a top-up to themselves.');
      await db.withTransactionAsync(async()=>{await db.runAsync('INSERT INTO rotating_fund_topups(group_id,pot_id,giver_member_id,amount,created_at,ticket_no,signature_name) VALUES(?,?,?,?,?,?,?)',groupId,selectedPot,giver,amount,new Date().toISOString(),`RF-TOPUP-${Date.now()}-${giver}`,topupSignature.trim());await db.runAsync('UPDATE rotating_fund_pots SET topup_total=topup_total+? WHERE id=?',amount,selectedPot);});
      setTopupAmount('');setTopupSignature('');setSelectedPot(null);setGiver(null);await refresh();Alert.alert('Top-up recorded','The giver and amount are saved as a refund obligation for when that giver later wins.');
    } catch(e:any){Alert.alert('Top-up not saved',e?.message||'Please try again.');}
  };

  const refundDueFor = (memberId:number, winningPotId:number) => topups.filter(t=>t.giver_member_id===memberId && Number(t.refunded_amount)<Number(t.amount) && winningPotId>t.pot_id).reduce((sum,t)=>sum+Number(t.amount),0);
  const markPayoutPaid = async (pot:Pot) => {
    const requiredRefunds=refundDueFor(pot.member_id,pot.id);
    if(requiredRefunds>0) return Alert.alert('Refunds outstanding',`Refund ${money(requiredRefunds)} before closing this payout.`);
    if(pot.payout_status==='NEXT_MEETING'&&(!meeting||meeting.meeting_number<=pot.meeting_number)) return Alert.alert('Payout not due','This winner is scheduled for the next meeting.');
    if(!winnerSignature.trim()) return Alert.alert('Winner acknowledgement required','Enter the winner’s name as the payout acknowledgement/signature.');
    Alert.alert('Confirm payout',`Mark ${money(pot.base_pot+pot.topup_total)} paid to ${pot.full_name}?`,[
      {text:'Cancel',style:'cancel'}, {text:'CONFIRM PAID',onPress:async()=>{try{const db=await getAppDatabase();await db.runAsync(`UPDATE rotating_fund_pots SET payout_status='PAID',paid_at=?,signature_name=?,signed_at=? WHERE id=? AND group_id=? AND winner_status<>'DECLINED'`,new Date().toISOString(),winnerSignature.trim(),new Date().toISOString(),pot.id,groupId);setWinnerSignature('');await refresh();}catch(e:any){Alert.alert('Payout not recorded',e?.message||'Please try again.');}}}
    ]);
  };

  const markRefundPaid = async (item:Topup) => {
    const amount=Number(refundAmounts[item.id]??item.amount);
    if(!Number.isFinite(amount)||amount<item.amount) return Alert.alert('Refund too small',`Refund must be at least ${money(item.amount)}.`);
    if(!refundSignature.trim()) return Alert.alert('Refund acknowledgement required','Enter the paying winner’s name as refund acknowledgement.');
    Alert.alert('Confirm refund',`Record ${money(amount)} paid by ${item.winner_name} to ${item.giver_name}?`,[
      {text:'Cancel',style:'cancel'}, {text:'Confirm paid',onPress:async()=>{try{const db=await getAppDatabase();await db.runAsync('UPDATE rotating_fund_topups SET refunded_amount=?,refunded_at=?,refund_ticket_no=?,refund_signature_name=? WHERE id=? AND refunded_amount=0',amount,new Date().toISOString(),`RF-REFUND-${item.id}`,refundSignature.trim(),item.id);setRefundSignature('');await refresh();}catch(e:any){Alert.alert('Refund not recorded',e?.message||'Please try again.');}}}
    ]);
  };

  const completeCycle = async () => {
    if(!cycle) return;
    const winnerIds=new Set(pots.filter(p=>p.cycle_id===cycle.id&&p.winner_status!=='DECLINED').map(p=>p.member_id));
    const missing=participants.filter(p=>!winnerIds.has(p.member_id));
    const unpaidFines=fines.filter(f=>f.status!=='PAID');
    const openPayouts=pots.filter(p=>p.cycle_id===cycle.id&&p.winner_status!=='DECLINED'&&p.payout_status!=='PAID');
    const openRefunds=topups.filter(t=>Number(t.refunded_amount)<Number(t.amount)&&pots.some(p=>p.cycle_id===cycle.id&&p.member_id===t.giver_member_id&&p.id>t.pot_id));
    if(missing.length||unpaidFines.length||openPayouts.length||openRefunds.length) return Alert.alert('Cycle cannot be completed',`${missing.length} enrolled member(s) have not won, ${unpaidFines.length} fine(s) remain unpaid, ${openPayouts.length} payout(s) remain open and ${openRefunds.length} refund(s) remain outstanding.`);
    Alert.alert('Complete Rotating Fund Cycle?','This closes the cycle. A new cycle can then be configured and enrolled.',[
      {text:'Cancel',style:'cancel'}, {text:'COMPLETE CYCLE',onPress:async()=>{try{const db=await getAppDatabase();await db.runAsync(`UPDATE rotating_fund_cycles SET status='COMPLETED',ended_at=? WHERE id=? AND status='ACTIVE'`,new Date().toISOString(),cycle.id);await refresh();Alert.alert('Cycle completed','The rules are now unlocked for the next cycle.');}catch(e:any){Alert.alert('Not completed',e?.message||'Please try again.');}}}
    ]);
  };

  const currentMeetingPots=pots.filter(p=>p.cycle_id===cycle?.id&&p.meeting_number===meeting?.meeting_number);
  const acceptedCurrentPots=currentMeetingPots.filter(p=>p.winner_status!=='DECLINED');
  const remainingSlots=cycle?Math.max(0,cycle.winners_per_meeting-acceptedCurrentPots.length):0;
  const outstanding=topups.filter(t=>Number(t.refunded_amount)<Number(t.amount)&&pots.some(p=>p.member_id===t.giver_member_id&&p.id>t.pot_id));
  const unpaidFines=fines.filter(f=>f.status!=='PAID');

  if (loading) return <SafeAreaView style={styles.safe}><View style={styles.content}><Text style={styles.heading}>Rotating Fund</Text><Text style={styles.info}>Loading fund records…</Text></View><BackButton /></SafeAreaView>;

  return <SafeAreaView style={styles.safe}><ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
    <Text style={styles.heading}>Rotating Fund & Spin Payout</Text>
    <Text style={styles.sub}>Cycle rules, enrolment, member payments, fines, wheel selection and payouts are stored locally with permanent audit tickets.</Text>

    <View style={styles.panel}>
      <Text style={styles.section}>1. Cycle Rules</Text>
      {cycle?<Text style={styles.lockNotice}>LOCKED — Cycle #{cycle.cycle_number} started {new Date(cycle.started_at).toLocaleDateString()}. These rules cannot be changed until this cycle is completed.</Text>:<Text style={styles.info}>Set the rules before starting a cycle. Starting locks all rules and the enrolled member list.</Text>}
      <Text style={styles.label}>Fixed Base Amount (also required to qualify for each draw)</Text>
      <TextInput editable={!cycle} style={[styles.input,!!cycle&&styles.readOnly]} value={base} onChangeText={setBase} keyboardType="decimal-pad" placeholder="Base contribution" />
      <Text style={styles.label}>Payout timing</Text>
      <View style={styles.choiceRow}><TouchableOpacity disabled={!!cycle} style={[styles.choice,timing==='same_day'&&styles.choiceOn,!!cycle&&styles.readOnly]} onPress={()=>setTiming('same_day')}><Text style={[styles.choiceText,timing==='same_day'&&styles.choiceTextOn]}>Same Day</Text></TouchableOpacity><TouchableOpacity disabled={!!cycle} style={[styles.choice,timing==='next_meeting'&&styles.choiceOn,!!cycle&&styles.readOnly]} onPress={()=>setTiming('next_meeting')}><Text style={[styles.choiceText,timing==='next_meeting'&&styles.choiceTextOn]}>Next Meeting</Text></TouchableOpacity></View>
      <Text style={styles.label}>Winners Per Meeting</Text>
      <View style={styles.choiceRow}>{[1,2,3,4].map(n=><TouchableOpacity disabled={!!cycle} key={n} style={[styles.numberChoice,winners===n&&styles.choiceOn,!!cycle&&styles.readOnly]} onPress={()=>setWinners(n)}><Text style={[styles.choiceText,winners===n&&styles.choiceTextOn]}>{n}</Text></TouchableOpacity>)}</View>
      <Text style={styles.label}>Contribution due every</Text>
      <View style={styles.choiceRow}><TouchableOpacity disabled={!!cycle} style={[styles.choice,frequency==='per_meeting'&&styles.choiceOn,!!cycle&&styles.readOnly]} onPress={()=>setFrequency('per_meeting')}><Text style={[styles.choiceText,frequency==='per_meeting'&&styles.choiceTextOn]}>Per Meeting</Text></TouchableOpacity><TouchableOpacity disabled={!!cycle} style={[styles.choice,frequency==='monthly'&&styles.choiceOn,!!cycle&&styles.readOnly]} onPress={()=>setFrequency('monthly')}><Text style={[styles.choiceText,frequency==='monthly'&&styles.choiceTextOn]}>Monthly</Text></TouchableOpacity></View>
      <Text style={styles.label}>Fine for missing the required contribution</Text>
      <TextInput editable={!cycle} style={[styles.input,!!cycle&&styles.readOnly]} value={fineAmount} onChangeText={setFineAmount} keyboardType="decimal-pad" placeholder="Fine amount (0 = no fine)" />
      {!cycle?<><TouchableOpacity style={styles.secondary} onPress={saveSettings}><Text style={styles.secondaryText}>Save Rules</Text></TouchableOpacity>
        <Text style={styles.section}>Members Joining This Cycle</Text>
        <Text style={styles.info}>Select the members who agree to participate. Only enrolled members can enter the wheel.</Text>
        {members.map(m=><TouchableOpacity key={m.id} style={styles.checkRow} onPress={()=>setSelectedMembers(old=>old.includes(m.id)?old.filter(id=>id!==m.id):[...old,m.id])}><Text style={styles.name}>{selectedMembers.includes(m.id)?'☑':'☐'}  {m.full_name}</Text><Text style={styles.info}>{m.member_number}</Text></TouchableOpacity>)}
        <Text style={styles.info}>Selected: {selectedMembers.length} member(s)</Text>
        <TouchableOpacity style={styles.primary} onPress={startCycle}><Text style={styles.primaryText}>START CYCLE & LOCK RULES</Text></TouchableOpacity>
      </>:<><Text style={styles.info}>Base: {money(cycle.base_amount)} · {cycle.contribution_frequency==='monthly'?'Monthly':'Per meeting'} · Fine: {money(cycle.fine_amount)} · {cycle.winners_per_meeting} winner(s) per meeting</Text><Text style={styles.section}>Enrolled Members ({participants.length})</Text>
        {participants.map(p=><View key={p.member_id} style={styles.rowCard}><Text style={styles.name}>{p.full_name} · {p.member_number}</Text><Text style={styles.info}>{p.status==='OPT_OUT_REQUESTED'?'OPT-OUT REQUESTED — STILL COUNTED IN THIS CYCLE':'ACTIVE PARTICIPANT'}</Text>{p.status==='ACTIVE'?<TouchableOpacity style={styles.smallButton} onPress={()=>requestOptOut(p.member_id)}><Text style={styles.smallButtonText}>Request opt out</Text></TouchableOpacity>:null}</View>)}
        <TouchableOpacity style={styles.dangerButton} onPress={completeCycle}><Text style={styles.dangerText}>COMPLETE CYCLE (WHEN ALL OBLIGATIONS ARE CLEARED)</Text></TouchableOpacity>
      </>}
    </View>

    {cycle?<>
      <View style={styles.panel}>
        <Text style={styles.section}>2. Member Payments & Fine Payments</Text>
        <Text style={styles.info}>Members pay their own rotating-fund contribution or outstanding fine here. Each entry receives a permanent ticket and typed member acknowledgement. Entries are append-only.</Text>
        <Text style={styles.label}>Member</Text>
        <View style={styles.memberWrap}>{participants.map(p=><TouchableOpacity key={p.member_id} onPress={()=>setPaymentMember(p.member_id)} style={[styles.memberChip,paymentMember===p.member_id&&styles.choiceOn]}><Text style={[styles.choiceText,paymentMember===p.member_id&&styles.choiceTextOn]}>{p.full_name}</Text></TouchableOpacity>)}</View>
        <Text style={styles.label}>Payment type</Text>
        <View style={styles.choiceRow}><TouchableOpacity style={[styles.choice,paymentType==='CONTRIBUTION'&&styles.choiceOn]} onPress={()=>setPaymentType('CONTRIBUTION')}><Text style={[styles.choiceText,paymentType==='CONTRIBUTION'&&styles.choiceTextOn]}>Contribution</Text></TouchableOpacity><TouchableOpacity style={[styles.choice,paymentType==='FINE'&&styles.choiceOn]} onPress={()=>setPaymentType('FINE')}><Text style={[styles.choiceText,paymentType==='FINE'&&styles.choiceTextOn]}>Fine</Text></TouchableOpacity></View>
        {paymentType==='FINE'&&<Text style={styles.info}>Unpaid fines: {unpaidFines.filter(f=>!paymentMember||f.member_id===paymentMember).length}</Text>}
        <TextInput style={styles.input} value={paymentAmount} onChangeText={setPaymentAmount} keyboardType="decimal-pad" placeholder={paymentType==='CONTRIBUTION'?`Contribution amount (required ${money(cycle.base_amount)})`:'Fine payment amount'} />
        <TextInput style={styles.input} value={signatureName} onChangeText={setSignatureName} placeholder="Member name / payment acknowledgement" />
        <TouchableOpacity style={styles.primary} onPress={addPayment}><Text style={styles.primaryText}>RECORD MEMBER PAYMENT</Text></TouchableOpacity>
        <Text style={styles.label}>Permanent Fine Register</Text>
        {fines.length===0?<Text style={styles.info}>No fines generated. Missed contributions are ticketed when the meeting draw is processed.</Text>:fines.map(f=><View key={f.id} style={styles.rowCard}><Text style={styles.name}>{f.full_name} · {money(f.amount)}</Text><Text style={styles.info}>{f.period_key} · {f.status} · Ticket {f.ticket_no}</Text><Text style={styles.info}>Issued {new Date(f.created_at).toLocaleString()}{f.status==='PAID'?' · Paid':''}</Text></View>)}
        <Text style={styles.label}>Permanent Member Payment Register</Text>
        {payments.length===0?<Text style={styles.info}>No member payments recorded yet.</Text>:payments.map(p=><View key={p.id} style={styles.rowCard}><Text style={styles.name}>{p.full_name} · {money(p.amount)} · {p.payment_type}</Text><Text style={styles.info}>Ticket {p.ticket_no} · {p.period_key}</Text><Text style={styles.info}>Acknowledged by {p.signature_name} · {new Date(p.paid_at).toLocaleString()}</Text></View>)}
      </View>

      <View style={styles.panel}>
        <Text style={styles.section}>3. Meeting Spin & Payout</Text>
        <Text style={styles.info}>Meeting: {meeting?`#${meeting.meeting_number}`:'No open meeting'} · Eligible members: {eligible.length} · Winners remaining: {remainingSlots}</Text>
        {winnerLabel?<Text style={styles.winner}>{winnerLabel}</Text>:null}
        {eligible.map(m=><Text key={m.id} style={styles.info}>• {m.full_name} · {m.member_number}</Text>)}
        <TouchableOpacity disabled={!meeting||cycle.fine_amount<=0} style={[styles.secondary,(!meeting||cycle.fine_amount<=0)&&styles.disabled]} onPress={applyMissedContributionFines}><Text style={styles.secondaryText}>CHECK MISSED CONTRIBUTIONS & ISSUE FINES</Text></TouchableOpacity>
        <TouchableOpacity disabled={spinning||!meeting||remainingSlots===0||eligible.length===0} style={[styles.primary,(spinning||!meeting||remainingSlots===0||eligible.length===0)&&styles.disabled]} onPress={spin}><Text style={styles.primaryText}>{spinning?'Spinning…':'SPIN THE WHEEL'}</Text></TouchableOpacity>
        {currentMeetingPots.map(p=><View key={p.id} style={styles.rowCard}><Text style={styles.name}>{p.full_name} · {p.member_number}</Text><Text style={styles.info}>{p.winner_status} · Ticket {p.ticket_no||`RF-WIN-${p.id}`}</Text><Text style={styles.info}>Base pot {money(p.base_pot)} + top-ups {money(p.topup_total)} · {p.payout_status}</Text>{p.winner_status!=='DECLINED'?<TouchableOpacity style={styles.dangerButton} onPress={()=>declineWinner(p)}><Text style={styles.dangerText}>DECLINE & RE-SPIN THIS MEETING</Text></TouchableOpacity>:<Text style={styles.info}>Declined for this meeting only. Eligible again next meeting if contribution is paid.</Text>}</View>)}
      </View>

      <View style={styles.panel}>
        <Text style={styles.section}>4. Top-ups & Refunds</Text>
        <Text style={styles.label}>Select winner</Text>
        {pots.filter(p=>p.winner_status!=='DECLINED').slice(0,30).map(p=><TouchableOpacity key={p.id} onPress={()=>setSelectedPot(p.id)} style={[styles.selectRow,selectedPot===p.id&&styles.selected]}><Text style={styles.name}>{p.full_name}</Text><Text style={styles.info}>{money(p.base_pot+p.topup_total)} · Meeting {p.meeting_number}</Text></TouchableOpacity>)}
        <Text style={styles.label}>Member giving top-up</Text>
        <View style={styles.memberWrap}>{participants.map(p=><TouchableOpacity key={p.member_id} onPress={()=>setGiver(p.member_id)} style={[styles.memberChip,giver===p.member_id&&styles.choiceOn]}><Text style={[styles.choiceText,giver===p.member_id&&styles.choiceTextOn]}>{p.full_name}</Text></TouchableOpacity>)}</View>
        <TextInput style={styles.input} value={topupAmount} onChangeText={setTopupAmount} keyboardType="decimal-pad" placeholder="Top-up amount" />
        <TextInput style={styles.input} value={topupSignature} onChangeText={setTopupSignature} placeholder="Giver name / top-up acknowledgement" />
        <TouchableOpacity style={styles.primary} onPress={addTopup}><Text style={styles.primaryText}>RECORD TOP-UP</Text></TouchableOpacity>
        <Text style={styles.label}>Outstanding refunds</Text>
        <TextInput style={styles.input} value={refundSignature} onChangeText={setRefundSignature} placeholder="Paying winner name / refund acknowledgement" />
        {outstanding.length===0?<Text style={styles.info}>No outstanding top-up refunds.</Text>:outstanding.map(t=><View key={t.id} style={styles.rowCard}><Text style={styles.name}>{t.winner_name} owes {t.giver_name}</Text><Text style={styles.info}>Original top-up: {money(t.amount)}</Text><TextInput style={styles.input} value={refundAmounts[t.id]??String(t.amount)} onChangeText={v=>setRefundAmounts(old=>({...old,[t.id]:v}))} keyboardType="decimal-pad" placeholder="Refund amount"/><TouchableOpacity style={styles.secondary} onPress={()=>markRefundPaid(t)}><Text style={styles.secondaryText}>Mark Refund PAID</Text></TouchableOpacity></View>)}
      </View>

      <View style={styles.panel}>
        <Text style={styles.section}>5. Permanent Winner & Payout Register</Text>
        <TextInput style={styles.input} value={winnerSignature} onChangeText={setWinnerSignature} placeholder="Winner name / payout acknowledgement" />
        {pots.length===0?<Text style={styles.info}>No winners selected yet.</Text>:pots.map(p=><View key={p.id} style={styles.rowCard}><Text style={styles.name}>{p.full_name} · {p.member_number}</Text><Text style={styles.info}>Meeting {p.meeting_number} · Base {money(p.base_pot)} · Top-ups {money(p.topup_total)}</Text><Text style={styles.info}>Total payout {money(p.base_pot+p.topup_total)} · {p.payout_status} · Ticket {p.ticket_no||`RF-WIN-${p.id}`}</Text>{p.signature_name?<Text style={styles.info}>Acknowledged by {p.signature_name}</Text>:null}{p.winner_status!=='DECLINED'&&p.payout_status!=='PAID'?<TouchableOpacity style={styles.secondary} onPress={()=>markPayoutPaid(p)}><Text style={styles.secondaryText}>Record payout & signature</Text></TouchableOpacity>:null}{topups.filter(t=>t.pot_id===p.id).map(t=><View key={t.id}><Text style={styles.info}>↳ {t.giver_name} added {money(t.amount)} · Ticket {t.ticket_no||`RF-TOPUP-${t.id}`} · Refund {t.refunded_amount>=t.amount?'PAID':'OWED'}</Text>{t.signature_name?<Text style={styles.info}>Top-up acknowledged by {t.signature_name}</Text>:null}{t.refund_ticket_no?<Text style={styles.info}>Refund ticket {t.refund_ticket_no} · acknowledged by {t.refund_signature_name||'—'}</Text>:null}</View>)}</View>)}
      </View>

      <View style={styles.panel}>
        <Text style={styles.section}>6. Member Loan Tickets</Text>
        <Text style={styles.info}>Loan tickets are linked to the permanent loan records. They remain visible here for audit alongside rotating-fund tickets.</Text>
        {loanTickets.length===0?<Text style={styles.info}>No loan records.</Text>:loanTickets.map(l=><View key={l.id} style={styles.rowCard}><Text style={styles.name}>{l.full_name} · {l.member_number}</Text><Text style={styles.info}>Ticket {l.ticket_no||`LOAN-${String(l.id).padStart(7,'0')}`} · Principal {money(l.principal_amount)}</Text><Text style={styles.info}>Issued {String(l.issue_date).slice(0,10)} · Due {String(l.due_date).slice(0,10)} · {l.status}</Text></View>)}
      </View>
    </>:null}
    <TouchableOpacity style={styles.back} onPress={()=>navigation.goBack()}><Text style={styles.backText}>Back</Text></TouchableOpacity>
  </ScrollView></SafeAreaView>;
}

const styles=StyleSheet.create({safe:{flex:1,backgroundColor:'#f8fafc'},content:{padding:16,paddingBottom:32},heading:{fontSize:25,fontWeight:'800',color:'#14532d'},sub:{fontSize:13,color:'#64748b',lineHeight:19,marginTop:5,marginBottom:12},panel:{backgroundColor:'#fff',borderWidth:1,borderColor:'#e2e8f0',borderRadius:13,padding:14,marginBottom:13},section:{fontSize:18,fontWeight:'800',color:'#166534',marginBottom:10,marginTop:10},label:{fontSize:13,fontWeight:'700',color:'#334155',marginTop:9,marginBottom:5},input:{borderWidth:1,borderColor:'#cbd5e1',borderRadius:9,paddingHorizontal:12,paddingVertical:10,color:'#0f172a',marginTop:5},readOnly:{backgroundColor:'#f1f5f9',color:'#64748b'},choiceRow:{flexDirection:'row',gap:8,marginBottom:5},choice:{flex:1,borderWidth:1,borderColor:'#cbd5e1',borderRadius:9,padding:11,alignItems:'center'},numberChoice:{flex:1,borderWidth:1,borderColor:'#cbd5e1',borderRadius:9,padding:11,alignItems:'center'},choiceOn:{backgroundColor:'#dcfce7',borderColor:'#16a34a'},choiceText:{fontSize:13,fontWeight:'700',color:'#334155'},choiceTextOn:{color:'#166534'},primary:{backgroundColor:'#16a34a',borderRadius:10,padding:14,alignItems:'center',marginTop:12},primaryText:{color:'#fff',fontWeight:'800'},disabled:{opacity:.45},info:{fontSize:13,color:'#475569',marginTop:4,lineHeight:19},winner:{fontSize:22,fontWeight:'900',color:'#15803d',textAlign:'center',padding:12},rowCard:{borderTopWidth:1,borderTopColor:'#e2e8f0',paddingVertical:10,marginTop:5},name:{fontSize:14,fontWeight:'800',color:'#0f172a'},selectRow:{borderWidth:1,borderColor:'#e2e8f0',borderRadius:9,padding:10,marginTop:6},selected:{borderColor:'#16a34a',backgroundColor:'#f0fdf4'},memberWrap:{flexDirection:'row',flexWrap:'wrap',gap:6,marginVertical:7},memberChip:{borderWidth:1,borderColor:'#cbd5e1',borderRadius:20,paddingVertical:7,paddingHorizontal:10},secondary:{backgroundColor:'#eff6ff',padding:11,borderRadius:8,marginTop:8,alignItems:'center'},secondaryText:{color:'#1d4ed8',fontWeight:'800'},back:{borderWidth:1,borderColor:'#16a34a',padding:13,borderRadius:10,alignItems:'center'},backText:{color:'#166534',fontWeight:'800'},lockNotice:{backgroundColor:'#fef3c7',color:'#92400e',padding:10,borderRadius:8,fontWeight:'800',lineHeight:19},checkRow:{borderBottomWidth:1,borderBottomColor:'#f1f5f9',paddingVertical:9},smallButton:{alignSelf:'flex-start',padding:7,marginTop:5,backgroundColor:'#fff7ed',borderRadius:7},smallButtonText:{color:'#9a3412',fontWeight:'700',fontSize:12},dangerButton:{backgroundColor:'#fee2e2',padding:11,borderRadius:8,marginTop:9,alignItems:'center'},dangerText:{color:'#991b1b',fontWeight:'800',fontSize:12}});
