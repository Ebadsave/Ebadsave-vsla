import React, { useCallback, useState } from 'react';
import { Alert, SafeAreaView, ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { getAppDatabase, getMembersByGroupId, getOpenMeeting, type MemberRecord } from '../database/database';

type Props = { navigation: any; route: { params: { groupId: number; executiveMemberId?: number; currency?: string } } };
type Settings = { base_amount: number; payout_timing: 'same_day' | 'next_meeting'; winners_per_meeting: number };
type Pot = { id: number; member_id: number; full_name: string; member_number: string; base_pot: number; topup_total: number; selected_at: string; payout_status: string; paid_at: string | null; meeting_number: number };
type Topup = { id: number; pot_id: number; giver_member_id: number; giver_name: string; amount: number; refunded_amount: number; refunded_at: string | null; winner_name: string; created_at: string };
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`; };

export default function RotatingFundScreen({ navigation, route }: Props) {
  const { groupId } = route.params;
  const currency = route.params.currency || 'UGX';
  const [settings, setSettings] = useState<Settings | null>(null);
  const [base, setBase] = useState('');
  const [timing, setTiming] = useState<'same_day'|'next_meeting'>('same_day');
  const [winners, setWinners] = useState(1);
  const [members, setMembers] = useState<MemberRecord[]>([]);
  const [meeting, setMeeting] = useState<any>(null);
  const [eligible, setEligible] = useState<MemberRecord[]>([]);
  const [pots, setPots] = useState<Pot[]>([]);
  const [topups, setTopups] = useState<Topup[]>([]);
  const [selectedPot, setSelectedPot] = useState<number|null>(null);
  const [giver, setGiver] = useState<number|null>(null);
  const [topupAmount, setTopupAmount] = useState('');
  const [refundAmounts, setRefundAmounts] = useState<Record<number,string>>({});
  const [loading, setLoading] = useState(true);
  const [spinning, setSpinning] = useState(false);
  const [winnerLabel, setWinnerLabel] = useState('');

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const db = await getAppDatabase();
      const [config, people, openMeeting] = await Promise.all([
        db.getFirstAsync<Settings>('SELECT base_amount, payout_timing, winners_per_meeting FROM rotating_fund_settings WHERE group_id = ?', groupId),
        getMembersByGroupId(groupId), getOpenMeeting(groupId),
      ]);
      setSettings(config || null); setMembers(people); setMeeting(openMeeting);
      if (config) { setBase(String(config.base_amount)); setTiming(config.payout_timing); setWinners(config.winners_per_meeting); }
      if (openMeeting) {
        const paid = await db.getAllAsync<{member_id:number}>(
          `SELECT member_id FROM financial_transactions WHERE group_id=? AND meeting_id=? AND date(created_at)=date(?) AND transaction_type='savings_contribution' AND reversed=0 GROUP BY member_id HAVING SUM(amount)>=?`,
          groupId, openMeeting.id, today(), Number(config?.base_amount || 0));
        const won = await db.getAllAsync<{member_id:number}>(`SELECT member_id FROM rotating_fund_pots WHERE group_id=? AND meeting_id=?`, groupId, openMeeting.id);
        const wonIds = new Set(won.map(x=>Number(x.member_id)));
        setEligible(people.filter(m => paid.some(x=>Number(x.member_id)===m.id) && !wonIds.has(m.id)));
        const p = await db.getAllAsync<Pot>(`SELECT p.*, m.full_name, m.member_number, gm.meeting_number FROM rotating_fund_pots p JOIN members m ON m.id=p.member_id JOIN group_meetings gm ON gm.id=p.meeting_id WHERE p.group_id=? ORDER BY p.id DESC`, groupId);
        setPots(p);
      } else { setEligible([]); setPots(await db.getAllAsync<Pot>(`SELECT p.*, m.full_name, m.member_number, gm.meeting_number FROM rotating_fund_pots p JOIN members m ON m.id=p.member_id JOIN group_meetings gm ON gm.id=p.meeting_id WHERE p.group_id=? ORDER BY p.id DESC`, groupId)); }
      const t = await db.getAllAsync<Topup>(`SELECT t.*, giver.full_name AS giver_name, winner.full_name AS winner_name FROM rotating_fund_topups t JOIN members giver ON giver.id=t.giver_member_id JOIN rotating_fund_pots p ON p.id=t.pot_id JOIN members winner ON winner.id=p.member_id WHERE t.group_id=? ORDER BY t.id DESC`, groupId);
      setTopups(t);
    } catch (e:any) { Alert.alert('Rotating Fund', e?.message || 'Unable to load rotating fund.'); }
    finally { setLoading(false); }
  }, [groupId]);
  useFocusEffect(useCallback(() => { refresh(); }, [refresh]));

  const saveSettings = async () => {
    const amount = Number(base);
    if (!Number.isFinite(amount) || amount <= 0) return Alert.alert('Invalid amount','Enter a base contribution greater than zero.');
    try {
      const db = await getAppDatabase();
      await db.runAsync(`INSERT INTO rotating_fund_settings(group_id,base_amount,payout_timing,winners_per_meeting,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(group_id) DO UPDATE SET base_amount=excluded.base_amount,payout_timing=excluded.payout_timing,winners_per_meeting=excluded.winners_per_meeting,updated_at=excluded.updated_at`, groupId, amount, timing, winners, new Date().toISOString());
      await refresh(); Alert.alert('Saved','Rotating Fund rules saved.');
    } catch(e:any) { Alert.alert('Unable to save',e?.message || 'Please try again.'); }
  };

  const spin = async () => {
    if (!meeting) return Alert.alert('No open meeting','Open a meeting before selecting winners.');
    if (!settings) return;
    if (eligible.length === 0) return Alert.alert('No eligible members',`Members must each contribute at least ${currency} ${Number(settings.base_amount).toLocaleString()} today before they can enter the spin.`);
    if (pots.filter(p=>p.meeting_number===meeting.meeting_number).length >= settings.winners_per_meeting) return Alert.alert('Winners complete','The configured number of winners has already been selected for this meeting.');
    setSpinning(true); setWinnerLabel('Spinning…');
    try {
      const db = await getAppDatabase();
      // Count every member who paid the fixed base today, including members
      // already selected in this meeting, so each winner receives an equal share.
      const paidCount = await db.getFirstAsync<{ count: number }>(
        `SELECT COUNT(*) AS count FROM (SELECT member_id FROM financial_transactions WHERE group_id=? AND meeting_id=? AND date(created_at)=date(?) AND transaction_type='savings_contribution' AND reversed=0 GROUP BY member_id HAVING SUM(amount)>=?)`,
        groupId, meeting.id, today(), Number(settings.base_amount),
      );
      const basePot = (Number(paidCount?.count || 0) * Number(settings.base_amount)) / settings.winners_per_meeting;
      if (basePot < Number(settings.base_amount)) throw new Error('There are not enough eligible member contributions to fund this winner slot.');
      const chosen = eligible[Math.floor(Math.random()*eligible.length)];
      await new Promise<void>(resolve=>{ let ticks=0; const timer=setInterval(()=>{ setWinnerLabel(eligible[Math.floor(Math.random()*eligible.length)].full_name); ticks+=1; if(ticks>=15){clearInterval(timer);setWinnerLabel(chosen.full_name);resolve();} },90); });
      await db.runAsync(`INSERT INTO rotating_fund_pots(group_id,meeting_id,member_id,base_pot,selected_at,payout_status) VALUES(?,?,?,?,?,?)`, groupId, meeting.id, chosen.id, basePot, new Date().toISOString(), settings.payout_timing==='same_day'?'DUE':'NEXT_MEETING');
      await refresh();
      Alert.alert('Winner selected',`${chosen.full_name} (${chosen.member_number})\nBase pot: ${currency} ${basePot.toLocaleString()}\nTop-ups can now be added to this winner.`);
    } catch(e:any) { Alert.alert('Spin not completed',e?.message || 'Please try again.'); }
    finally { setSpinning(false); }
  };

  const addTopup = async () => {
    const amount=Number(topupAmount);
    if (!selectedPot || !giver) return Alert.alert('Select details','Choose a winner and the member giving the top-up.');
    if (!Number.isFinite(amount)||amount<=0) return Alert.alert('Invalid amount','Enter an amount greater than zero.');
    try {
      const db=await getAppDatabase();
      const winner=await db.getFirstAsync<{member_id:number; payout_status:string}>('SELECT member_id, payout_status FROM rotating_fund_pots WHERE id=? AND group_id=?',selectedPot,groupId);
      if (!winner) throw new Error('Selected winner is no longer available.');
      if (winner.payout_status==='PAID') throw new Error('This winner has already been paid. Top-ups are closed for this pot.');
      if (Number(winner.member_id)===giver) throw new Error('A winner cannot give a top-up to themselves.');
      await db.withTransactionAsync(async()=>{
        await db.runAsync('INSERT INTO rotating_fund_topups(group_id,pot_id,giver_member_id,amount,created_at) VALUES(?,?,?,?,?)',groupId,selectedPot,giver,amount,new Date().toISOString());
        await db.runAsync('UPDATE rotating_fund_pots SET topup_total=topup_total+? WHERE id=?',amount,selectedPot);
      });
      setTopupAmount(''); setSelectedPot(null); setGiver(null); await refresh();
      Alert.alert('Top-up recorded','The giver and amount are saved. This exact amount becomes a refund obligation when the giver later wins.');
    } catch(e:any){Alert.alert('Top-up not saved',e?.message||'Please try again.');}
  };

  const markPayoutPaid = async (pot: Pot) => {
    const requiredRefunds = refundDueFor(pot.member_id, pot.id);
    if (requiredRefunds > 0) return Alert.alert('Refunds still outstanding', `The previous winner must refund ${money(requiredRefunds)} before this winner's payout can be marked PAID.`);
    if (pot.payout_status === 'NEXT_MEETING' && (!meeting || meeting.meeting_number <= pot.meeting_number)) {
      return Alert.alert('Payout not due yet', 'This winner is scheduled to receive the payout at the next meeting.');
    }
    Alert.alert('Confirm payout', `Mark ${pot.full_name}'s rotating fund payout as PAID?`, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Confirm paid', onPress: async () => {
        try { const db = await getAppDatabase(); await db.runAsync(`UPDATE rotating_fund_pots SET payout_status='PAID', paid_at=? WHERE id=? AND group_id=?`, new Date().toISOString(), pot.id, groupId); await refresh(); }
        catch (e:any) { Alert.alert('Payout not recorded', e?.message || 'Please try again.'); }
      } },
    ]);
  };

  const markRefundPaid = async (item:Topup) => {
    const amount=Number(refundAmounts[item.id] ?? item.amount);
    if (!Number.isFinite(amount)||amount<item.amount) return Alert.alert('Refund too small',`Refund must be at least ${currency} ${item.amount.toLocaleString()}.`);
    Alert.alert('Confirm refund',`Record ${currency} ${amount.toLocaleString()} paid by ${item.winner_name} to ${item.giver_name}?`,[
      {text:'Cancel',style:'cancel'}, {text:'Confirm paid',onPress:async()=>{try{const db=await getAppDatabase();await db.runAsync('UPDATE rotating_fund_topups SET refunded_amount=?,refunded_at=? WHERE id=? AND refunded_amount=0',amount,new Date().toISOString(),item.id);await refresh();}catch(e:any){Alert.alert('Refund not recorded',e?.message||'Please try again.');}}}
    ]);
  };

  const outstanding = topups.filter(t=>Number(t.refunded_amount)<Number(t.amount) && pots.some(p=>p.member_id===t.giver_member_id && p.id>t.pot_id));
  const refundDueFor = (memberId:number, winningPotId:number) => topups.filter(t=>t.giver_member_id===memberId && Number(t.refunded_amount)<Number(t.amount) && winningPotId>t.pot_id).reduce((sum,t)=>sum+Number(t.amount),0);
  const money=(n:number)=>`${currency} ${Number(n||0).toLocaleString()}`;
  const currentMeetingPots = pots.filter(p=>p.meeting_number===meeting?.meeting_number);
  const remainingSlots = settings ? Math.max(0,settings.winners_per_meeting-currentMeetingPots.length) : 0;

  return <SafeAreaView style={styles.safe}><ScrollView contentContainerStyle={styles.content}>
    <Text style={styles.heading}>Rotating Fund</Text>
    <Text style={styles.sub}>Members who contribute the fixed base amount today qualify for the random draw.</Text>
    <View style={styles.panel}>
      <Text style={styles.section}>Fund Setup</Text>
      <Text style={styles.label}>Fixed Base Amount (each member contributes)</Text>
      <TextInput style={styles.input} value={base} onChangeText={setBase} keyboardType="decimal-pad" placeholder="Enter base amount" />
      <Text style={styles.label}>Payout timing</Text>
      <View style={styles.choiceRow}><TouchableOpacity style={[styles.choice,timing==='same_day'&&styles.choiceOn]} onPress={()=>setTiming('same_day')}><Text style={[styles.choiceText,timing==='same_day'&&styles.choiceTextOn]}>Same Day</Text></TouchableOpacity><TouchableOpacity style={[styles.choice,timing==='next_meeting'&&styles.choiceOn]} onPress={()=>setTiming('next_meeting')}><Text style={[styles.choiceText,timing==='next_meeting'&&styles.choiceTextOn]}>Next Meeting</Text></TouchableOpacity></View>
      <Text style={styles.label}>Winners Per Meeting</Text>
      <View style={styles.choiceRow}>{[1,2,3,4].map(n=><TouchableOpacity key={n} style={[styles.numberChoice,winners===n&&styles.choiceOn]} onPress={()=>setWinners(n)}><Text style={[styles.choiceText,winners===n&&styles.choiceTextOn]}>{n}</Text></TouchableOpacity>)}</View>
      <TouchableOpacity style={styles.primary} onPress={saveSettings}><Text style={styles.primaryText}>Save Fund Rules</Text></TouchableOpacity>
    </View>
    {settings&&<View style={styles.panel}>
      <Text style={styles.section}>Today's Spin</Text>
      <Text style={styles.info}>Meeting: {meeting?`#${meeting.meeting_number}`:'No open meeting'}</Text>
      <Text style={styles.info}>Eligible members: {eligible.length}</Text>
      <Text style={styles.info}>Winners remaining: {remainingSlots}</Text>
      {winnerLabel? <Text style={styles.winner}>{winnerLabel}</Text>:null}
      <Text style={styles.label}>Members who paid the base amount today</Text>
      {eligible.map(m=><Text key={m.id} style={styles.info}>• {m.full_name} · {m.member_number}</Text>)}
      <TouchableOpacity disabled={spinning||!meeting||remainingSlots===0||eligible.length===0} style={[styles.primary,(spinning||!meeting||remainingSlots===0||eligible.length===0)&&styles.disabled]} onPress={spin}><Text style={styles.primaryText}>{spinning?'Spinning…':'SPIN THE WHEEL'}</Text></TouchableOpacity>
      {currentMeetingPots.map(p=><View key={p.id} style={styles.rowCard}><Text style={styles.name}>{p.full_name} · {p.member_number}</Text><Text style={styles.info}>Base pot {money(p.base_pot)} + top-ups {money(p.topup_total)} + refunds due {money(refundDueFor(p.member_id,p.id))}</Text></View>)}
    </View>}
    <View style={styles.panel}>
      <Text style={styles.section}>Add Top-up to a Winner</Text>
      <Text style={styles.label}>Select winner</Text>
      {pots.slice(0,20).map(p=><TouchableOpacity key={p.id} onPress={()=>setSelectedPot(p.id)} style={[styles.selectRow,selectedPot===p.id&&styles.selected]}><Text style={styles.name}>{p.full_name}</Text><Text style={styles.info}>{money(p.base_pot+p.topup_total)} · Meeting {p.meeting_number}</Text></TouchableOpacity>)}
      <Text style={styles.label}>Member giving the top-up</Text>
      <View style={styles.memberWrap}>{members.map(m=><TouchableOpacity key={m.id} onPress={()=>setGiver(m.id)} style={[styles.memberChip,giver===m.id&&styles.choiceOn]}><Text style={[styles.choiceText,giver===m.id&&styles.choiceTextOn]}>{m.full_name}</Text></TouchableOpacity>)}</View>
      <TextInput style={styles.input} value={topupAmount} onChangeText={setTopupAmount} keyboardType="decimal-pad" placeholder="Top-up amount" />
      <TouchableOpacity style={styles.primary} onPress={addTopup}><Text style={styles.primaryText}>Record Top-up</Text></TouchableOpacity>
    </View>
    <View style={styles.panel}><Text style={styles.section}>Refunds Owed to Future Winners</Text><Text style={styles.sub}>When a giver later wins, the previous winner must refund at least the original top-up amount.</Text>
      {outstanding.length===0?<Text style={styles.info}>No outstanding top-up refunds.</Text>:outstanding.map(t=><View key={t.id} style={styles.rowCard}><Text style={styles.name}>{t.winner_name} owes {t.giver_name}</Text><Text style={styles.info}>Original top-up: {money(t.amount)}</Text><TextInput style={styles.input} value={refundAmounts[t.id]??String(t.amount)} onChangeText={v=>setRefundAmounts(old=>({...old,[t.id]:v}))} keyboardType="decimal-pad" placeholder="Refund amount"/><TouchableOpacity style={styles.secondary} onPress={()=>markRefundPaid(t)}><Text style={styles.secondaryText}>Mark Refund PAID</Text></TouchableOpacity></View>)}
    </View>
    <View style={styles.panel}><Text style={styles.section}>Full Winner History</Text>{pots.length===0?<Text style={styles.info}>No winners selected yet.</Text>:pots.map(p=><View key={p.id} style={styles.rowCard}><Text style={styles.name}>{p.full_name} · {p.member_number}</Text><Text style={styles.info}>Meeting {p.meeting_number} · Base {money(p.base_pot)} · Top-ups {money(p.topup_total)}</Text><Text style={styles.info}>Total payout: {money(p.base_pot+p.topup_total+refundDueFor(p.member_id,p.id))} · {p.payout_status}{p.paid_at?` · Paid ${new Date(p.paid_at).toLocaleDateString()}`:''}</Text><TouchableOpacity style={styles.secondary} onPress={()=>markPayoutPaid(p)}><Text style={styles.secondaryText}>Mark Payout PAID</Text></TouchableOpacity>{topups.filter(t=>t.pot_id===p.id).map(t=><Text key={t.id} style={styles.info}>↳ {t.giver_name} added {money(t.amount)} · Refund {t.refunded_amount>=t.amount?`PAID ${t.refunded_at?new Date(t.refunded_at).toLocaleDateString():''}`:'OWED'}</Text>)}</View>)}</View>
    <TouchableOpacity style={styles.back} onPress={()=>navigation.goBack()}><Text style={styles.backText}>Back</Text></TouchableOpacity>
  </ScrollView></SafeAreaView>;
}
const styles=StyleSheet.create({safe:{flex:1,backgroundColor:'#f8fafc'},content:{padding:16,paddingBottom:32},heading:{fontSize:25,fontWeight:'800',color:'#14532d'},sub:{fontSize:13,color:'#64748b',lineHeight:19,marginTop:5,marginBottom:12},panel:{backgroundColor:'#fff',borderWidth:1,borderColor:'#e2e8f0',borderRadius:13,padding:14,marginBottom:13},section:{fontSize:18,fontWeight:'800',color:'#166534',marginBottom:10},label:{fontSize:13,fontWeight:'700',color:'#334155',marginTop:9,marginBottom:5},input:{borderWidth:1,borderColor:'#cbd5e1',borderRadius:9,paddingHorizontal:12,paddingVertical:10,color:'#0f172a',marginTop:5},choiceRow:{flexDirection:'row',gap:8,marginBottom:5},choice:{flex:1,borderWidth:1,borderColor:'#cbd5e1',borderRadius:9,padding:11,alignItems:'center'},numberChoice:{flex:1,borderWidth:1,borderColor:'#cbd5e1',borderRadius:9,padding:11,alignItems:'center'},choiceOn:{backgroundColor:'#dcfce7',borderColor:'#16a34a'},choiceText:{fontSize:13,fontWeight:'700',color:'#334155'},choiceTextOn:{color:'#166534'},primary:{backgroundColor:'#16a34a',borderRadius:10,padding:14,alignItems:'center',marginTop:12},primaryText:{color:'#fff',fontWeight:'800'},disabled:{opacity:.45},info:{fontSize:13,color:'#475569',marginTop:4},winner:{fontSize:22,fontWeight:'900',color:'#15803d',textAlign:'center',padding:12},rowCard:{borderTopWidth:1,borderTopColor:'#e2e8f0',paddingVertical:10,marginTop:5},name:{fontSize:14,fontWeight:'800',color:'#0f172a'},selectRow:{borderWidth:1,borderColor:'#e2e8f0',borderRadius:9,padding:10,marginTop:6},selected:{borderColor:'#16a34a',backgroundColor:'#f0fdf4'},memberWrap:{flexDirection:'row',flexWrap:'wrap',gap:6,marginVertical:7},memberChip:{borderWidth:1,borderColor:'#cbd5e1',borderRadius:20,paddingVertical:7,paddingHorizontal:10},secondary:{backgroundColor:'#eff6ff',padding:11,borderRadius:8,marginTop:8,alignItems:'center'},secondaryText:{color:'#1d4ed8',fontWeight:'800'},back:{borderWidth:1,borderColor:'#16a34a',padding:13,borderRadius:10,alignItems:'center'},backText:{color:'#166534',fontWeight:'800'}});
