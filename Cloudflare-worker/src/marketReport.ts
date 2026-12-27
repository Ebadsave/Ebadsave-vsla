// App Owner market report. Totals only: no names, phone numbers or member rows.
//   sale     - whole app + districts with at least 10 groups. May be shared.
//   internal - one row per group, by KYA number. App Owner only, never sold.
import type { AuthD1Database } from './auth';
import type { ReportTable } from './marketPdf';

export const MIN_GROUPS = 10;

export type GroupTotals = {
  groupNumber: number;
  district: string;
  country: string;
  members: number;
  women: number;
  genderKnown: number;
  youth: number;
  ageKnown: number;
  savings: number;
  loans: number;
  /** null when the group has loans but no member list, so overdue cannot be worked out. */
  overdue: number | null;
  updatedAt: string;
};

export async function loadGroupTotals(db: AuthD1Database, today: string): Promise<GroupTotals[]> {
  const result = await db.prepare(
    `SELECT r.group_number AS groupNumber, r.district, r.country,
            s.active_members AS summaryMembers, s.total_savings_ugx AS summarySavings,
            s.outstanding_loans_ugx AS summaryLoans, s.updated_at AS summaryUpdated,
            m.members, m.women, m.genderKnown, m.youth, m.ageKnown, m.savings, m.loans, m.overdue, m.rosterUpdated
     FROM production_group_registry r
     LEFT JOIN passbook_group_summaries s ON s.group_id = r.group_id
     LEFT JOIN (
       SELECT group_id, COUNT(*) AS members,
              SUM(CASE WHEN gender = 'F' THEN 1 ELSE 0 END) AS women,
              SUM(CASE WHEN gender IN ('F', 'M') THEN 1 ELSE 0 END) AS genderKnown,
              SUM(CASE WHEN youth = 'Y' THEN 1 ELSE 0 END) AS youth,
              SUM(CASE WHEN youth IN ('Y', 'N') THEN 1 ELSE 0 END) AS ageKnown,
              SUM(total_savings_ugx) AS savings, SUM(loan_balance_ugx) AS loans,
              SUM(CASE WHEN loan_due_date IS NOT NULL AND loan_due_date < ? THEN loan_balance_ugx ELSE 0 END) AS overdue,
              MAX(updated_at) AS rosterUpdated
       FROM group_member_roster GROUP BY group_id
     ) m ON m.group_id = r.group_id
     WHERE r.status = 'active' AND (s.group_id IS NOT NULL OR m.group_id IS NOT NULL)
     ORDER BY r.group_number`,
  ).bind(today).all<Record<string, unknown>>();

  return (result.results ?? []).map((row) => {
    const hasRoster = row.members !== null && row.members !== undefined;
    const loans = Number(hasRoster ? row.loans : row.summaryLoans) || 0;
    return {
      groupNumber: Number(row.groupNumber),
      district: String(row.district ?? '').trim(),
      country: String(row.country ?? '').trim(),
      members: Number(hasRoster ? row.members : row.summaryMembers) || 0,
      women: Number(row.women) || 0,
      genderKnown: Number(row.genderKnown) || 0,
      youth: Number(row.youth) || 0,
      ageKnown: Number(row.ageKnown) || 0,
      savings: Number(hasRoster ? row.savings : row.summarySavings) || 0,
      loans,
      overdue: hasRoster ? Number(row.overdue) || 0 : loans === 0 ? 0 : null,
      updatedAt: String((hasRoster ? row.rosterUpdated : row.summaryUpdated) ?? ''),
    };
  });
}

const CONTACT = 'Contact 0782685687';
const money = (value: number) => value.toLocaleString('en-US');

/** Members, women %, male %, youth %, savings, loans, overdue loans. */
function figures(groups: GroupTotals[]): string[] {
  const sum = (pick: (g: GroupTotals) => number) => groups.reduce((total, g) => total + pick(g), 0);
  const known = sum((g) => g.genderKnown);
  const ages = sum((g) => g.ageKnown);
  const percent = (part: number, whole: number) =>
    whole > 0 ? `${Math.round((part / whole) * 1000) / 10}%` : 'n/a';
  const hasOverdue = groups.some((g) => g.overdue !== null);
  return [
    money(sum((g) => g.members)),
    percent(sum((g) => g.women), known),
    percent(known - sum((g) => g.women), known),
    percent(sum((g) => g.youth), ages),
    money(sum((g) => g.savings)),
    money(sum((g) => g.loans)),
    hasOverdue ? money(sum((g) => g.overdue ?? 0)) : 'n/a',
  ];
}

const FIGURES = ['Members', 'Women %', 'Male %', 'Youth %', 'Total savings UGX', 'Total loans UGX', 'Overdue loans UGX'];

function notes(groups: GroupTotals[]): string[] {
  const members = groups.reduce((total, g) => total + g.members, 0);
  const known = groups.reduce((total, g) => total + g.genderKnown, 0);
  const ages = groups.reduce((total, g) => total + g.ageKnown, 0);
  const overdue = groups.filter((g) => g.overdue !== null).length;
  return [
    `Women % and Male % are based on ${money(known)} of ${money(members)} members with gender recorded.`,
    `Youth % (ages 18 to 30, as recorded) is based on ${money(ages)} of ${money(members)} members with age recorded.`,
    `Overdue loans cover ${overdue} of ${groups.length} groups. Figures are as of each group's last sync. n/a = not available.`,
  ];
}

/** Returns null when there are fewer than 10 groups in total. */
export function saleReport(groups: GroupTotals[], today: string): ReportTable | null {
  if (groups.length < MIN_GROUPS) return null;

  const byDistrict = new Map<string, GroupTotals[]>();
  for (const g of groups) {
    const key = `${g.country.toLowerCase()}|${g.district.toLowerCase().replace(/\s+/g, ' ')}`;
    byDistrict.set(key, [...(byDistrict.get(key) ?? []), g]);
  }
  const all = [...byDistrict.values()];
  const shown = all.filter((list) => list.length >= MIN_GROUPS).sort((a, b) => b.length - a.length);
  const rest = all.filter((list) => list.length < MIN_GROUPS).flat();
  // Total minus the listed districts must never expose fewer than 10 groups.
  while (rest.length > 0 && rest.length < MIN_GROUPS && shown.length > 0) rest.push(...shown.pop()!);

  const rows: string[][] = [
    ['ALL', '', String(groups.length), ...figures(groups)],
    ...shown.map((list) => [list[0].district, list[0].country, String(list.length), ...figures(list)]),
  ];
  if (rest.length >= MIN_GROUPS) rows.push(['Other districts', '', String(rest.length), ...figures(rest)]);
  return {
    title: 'EBADSAVE anonymous market report',
    date: today,
    header: ['Area', 'Country', 'Groups', ...FIGURES],
    widths: [110, 70, 45, 55, 50, 45, 45, 115, 110, 117],
    rows,
    notes: notes(groups),
    footer: `This anonymous data is generated by Ebadsave app. ${CONTACT}`,
  };
}

export function internalReport(groups: GroupTotals[], today: string): ReportTable {
  return {
    title: 'INTERNAL - APP OWNER ONLY - NOT FOR SALE',
    date: today,
    header: ['Group number', 'District', ...FIGURES, 'Last synced (UTC)'],
    widths: [75, 135, 48, 48, 45, 45, 90, 90, 96, 90],
    rows: groups.map((g) => [`KYA ${g.groupNumber}`, g.district, ...figures([g]), g.updatedAt.slice(0, 16)]),
    notes: notes(groups),
    footer: `Generated by Ebadsave app. ${CONTACT}`,
  };
}
