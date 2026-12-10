import { createClient, SupabaseClient } from '@supabase/supabase-js';
import {
  User,
  Product,
  PurchaseIntake,
  Sale,
  DebtRecord,
  CustomerAccount,
  CustomerTransaction,
  CustomerTransactionType,
  DepoMovement,
  DepoMovementType,
  DailyReport,
  Expense,
  AppSettings,
  AuditLog,
  InventoryCount,
  InventoryCountItem,
  InventoryCountStatus,
} from '../types';

export interface SupabaseConfig {
  url: string;
  anonKey: string;
}

// Retrieve config from env variables or user-configured localStorage
export function getSupabaseConfig(): SupabaseConfig {
  const envUrl = (import.meta.env.VITE_SUPABASE_URL as string) || '';
  const envKey = (import.meta.env.VITE_SUPABASE_ANON_KEY as string) || '';

  const localUrl = typeof window !== 'undefined' ? localStorage.getItem('zalbar_supabase_url') || '' : '';
  const localKey = typeof window !== 'undefined' ? localStorage.getItem('zalbar_supabase_anon_key') || '' : '';

  return {
    url: localUrl.trim() || envUrl.trim(),
    anonKey: localKey.trim() || envKey.trim(),
  };
}

export function saveSupabaseConfig(url: string, anonKey: string): void {
  if (typeof window !== 'undefined') {
    localStorage.setItem('zalbar_supabase_url', url.trim());
    localStorage.setItem('zalbar_supabase_anon_key', anonKey.trim());
    // Reset client cache so it recreates with new credentials
    cachedClient = null;
  }
}

export function clearSupabaseConfig(): void {
  if (typeof window !== 'undefined') {
    localStorage.removeItem('zalbar_supabase_url');
    localStorage.removeItem('zalbar_supabase_anon_key');
    cachedClient = null;
  }
}

let cachedClient: SupabaseClient | null = null;

export function getSupabaseClient(): SupabaseClient | null {
  if (cachedClient) return cachedClient;

  const { url, anonKey } = getSupabaseConfig();
  if (!url || !anonKey || url === 'MY_SUPABASE_URL' || anonKey === 'MY_SUPABASE_ANON_KEY') {
    return null;
  }

  try {
    cachedClient = createClient(url, anonKey, {
      auth: {
        persistSession: false,
      },
      realtime: {
        params: {
          eventsPerSecond: 10,
        },
      },
    });
    return cachedClient;
  } catch (err) {
    console.error('Failed to initialize Supabase client:', err);
    return null;
  }
}

export function isSupabaseConfigured(): boolean {
  return getSupabaseClient() !== null;
}

// Test connection by fetching a count or pinging a table
export async function testSupabaseConnection(
  testUrl?: string,
  testKey?: string
): Promise<{ success: boolean; message: string }> {
  try {
    const url = testUrl || getSupabaseConfig().url;
    const key = testKey || getSupabaseConfig().anonKey;

    if (!url || !key) {
      return { success: false, message: 'URL və ya Anon Key daxil edilməyib.' };
    }

    const testClient = createClient(url, key);
    // Attempt a light query
    const { error } = await testClient.from('products').select('id').limit(1);

    if (error) {
      // Check if table missing (need schema) vs credentials invalid
      if (error.code === '42P01' || error.message.includes('relation') || error.message.includes('not found')) {
        return {
          success: true,
          message: 'Supabase-ə qoşuldu! Qeyd: Cədvəllər hələ yaradılmayıb. Zəhmət olmasa "supabase_schema.sql" skriptini icra edin.',
        };
      }
      return { success: false, message: `Xəta: ${error.message} (${error.code || ''})` };
    }

    return { success: true, message: 'Supabase verilənlər bazasına uğurla qoşuldu! Real-vaxt sinxronizasiya aktivdir.' };
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    return { success: false, message: `Bağlantı xətası: ${errMsg}` };
  }
}

// Database Row Types & Mapping functions
export function mapProductToDB(p: Product) {
  return {
    id: p.id,
    name: p.name,
    barcode: p.barcode,
    sale_price: p.salePrice,
    buy_price: p.buyPrice,
    category: p.category,
    volume: p.volume || null,
    initial_stock: p.initialStock,
    adjustment_offset: Number(p.adjustmentOffset) || 0,
    ...(p.currentStock !== undefined ? { current_stock: Number(p.currentStock) || 0 } : {}),
    min_stock_alert: p.minStockAlert,
    note: p.note || null,
    image: p.image || null,
    created_at: p.createdAt,
  };
}

export function mapDBToProduct(row: any): Product {
  return {
    id: row.id,
    name: row.name,
    barcode: row.barcode,
    salePrice: Number(row.sale_price) || 0,
    buyPrice: Number(row.buy_price) || 0,
    category: row.category,
    volume: row.volume || undefined,
    initialStock: Number(row.initial_stock) || 0,
    adjustmentOffset: Number(row.adjustment_offset) || 0,
    currentStock: row.current_stock !== null && row.current_stock !== undefined ? Number(row.current_stock) : undefined,
    minStockAlert: Number(row.min_stock_alert) || 0,
    note: row.note || undefined,
    image: row.image || undefined,
    createdAt: row.created_at,
  };
}

export function mapSaleToDB(s: Sale) {
  return {
    id: s.id,
    date: s.date,
    time: s.time,
    items: s.items,
    subtotal_amount: s.subtotalAmount ?? s.totalAmount + (s.discountAmount || 0),
    discount_amount: s.discountAmount || 0,
    total_amount: s.totalAmount,
    payment_type: s.paymentType,
    payment_split: s.paymentSplit || null,
    debtor_name: s.debtorName || null,
    debtor_phone: s.debtorPhone || null,
    original_date: s.originalDate || s.date,
    date_changed_at: s.dateChangedAt || null,
    updated_at: s.updatedAt || null,
    is_confirmed: s.isConfirmed,
    confirmed_at: s.confirmedAt || null,
    confirmed_by: s.confirmedBy || null,
    is_cancelled: Boolean(s.isCancelled),
    cancelled_at: s.cancelledAt || null,
    cancelled_by: s.cancelledBy || null,
    cancel_reason: s.cancelReason || null,
    edit_history: s.editHistory || [],
    created_at: s.createdAt,
    created_by: s.createdBy,
  };
}

export function mapSaleToLegacyDB(s: Sale) {
  return {
    id: s.id,
    date: s.date,
    time: s.time,
    items: s.items,
    total_amount: s.totalAmount,
    payment_type: s.paymentType === 'qarisik' ? (Number(s.paymentSplit?.borc) > 0 ? 'borc' : 'naqd') : s.paymentType,
    debtor_name: s.debtorName || null,
    is_confirmed: s.isConfirmed,
    confirmed_at: s.confirmedAt || null,
    confirmed_by: s.confirmedBy || null,
    created_at: s.createdAt,
    created_by: s.createdBy,
  };
}

export function mapDBToSale(row: any): Sale {
  const totalAmount = Number(row.total_amount) || 0;
  const discountAmount = Number(row.discount_amount) || 0;
  return {
    id: row.id,
    date: row.date,
    time: row.time,
    items: row.items || [],
    subtotalAmount:
      row.subtotal_amount !== null && row.subtotal_amount !== undefined
        ? Number(row.subtotal_amount)
        : Math.round((totalAmount + discountAmount) * 100) / 100,
    discountAmount,
    totalAmount,
    paymentType: row.payment_type,
    paymentSplit: row.payment_split || undefined,
    debtorName: row.debtor_name || undefined,
    debtorPhone: row.debtor_phone || undefined,
    originalDate: row.original_date || undefined,
    dateChangedAt: row.date_changed_at || undefined,
    updatedAt: row.updated_at || undefined,
    isConfirmed: Boolean(row.is_confirmed),
    confirmedAt: row.confirmed_at || undefined,
    confirmedBy: row.confirmed_by || undefined,
    isCancelled: Boolean(row.is_cancelled),
    cancelledAt: row.cancelled_at || undefined,
    cancelledBy: row.cancelled_by || undefined,
    cancelReason: row.cancel_reason || undefined,
    editHistory: Array.isArray(row.edit_history) ? row.edit_history : undefined,
    createdAt: row.created_at,
    createdBy: row.created_by,
  };
}

export function mapPurchaseToDB(p: PurchaseIntake) {
  return {
    id: p.id,
    date: p.date,
    product_id: p.productId,
    product_name: p.productName,
    quantity: p.quantity,
    paid_amount: p.paidAmount,
    note: p.note || null,
    idempotency_key: p.idempotencyKey || null,
    created_at: p.createdAt,
    created_by: p.createdBy,
  };
}

export function mapDBToPurchase(row: any): PurchaseIntake {
  return {
    id: row.id,
    date: row.date,
    productId: row.product_id,
    productName: row.product_name,
    quantity: Number(row.quantity) || 0,
    paidAmount: Number(row.paid_amount) || 0,
    note: row.note || undefined,
    idempotencyKey: row.idempotency_key || undefined,
    createdAt: row.created_at,
    createdBy: row.created_by,
  };
}

export function mapDebtToDB(d: DebtRecord) {
  return {
    id: d.id,
    debtor_name: d.debtorName,
    debtor_phone: d.debtorPhone || null,
    items: d.items,
    total_amount: d.totalAmount,
    paid_amount: d.paidAmount,
    remaining_amount: d.remainingAmount,
    date: d.date,
    status: d.status,
    sale_id: d.saleId || null,
    notes: d.notes || null,
    payments: d.payments || [],
    is_cancelled: Boolean(d.isCancelled),
    cancelled_at: d.cancelledAt || null,
    cancelled_by: d.cancelledBy || null,
    ...(d.isDeleted
      ? {
          is_deleted: true,
          deleted_at: d.deletedAt || null,
          deleted_by: d.deletedBy || null,
        }
      : {}),
    created_at: d.createdAt,
    updated_at: d.updatedAt,
  };
}

export function mapDebtToLegacyDB(d: DebtRecord) {
  return {
    id: d.id,
    debtor_name: d.debtorName,
    items: d.items,
    total_amount: d.totalAmount,
    paid_amount: d.paidAmount,
    remaining_amount: d.remainingAmount,
    date: d.date,
    status: d.status,
    sale_id: d.saleId || null,
    notes: d.notes || null,
    payments: d.payments || [],
    created_at: d.createdAt,
    updated_at: d.updatedAt,
  };
}

export function mapDBToDebt(row: any): DebtRecord {
  return {
    id: row.id,
    debtorName: row.debtor_name,
    debtorPhone: row.debtor_phone || undefined,
    items: row.items || [],
    totalAmount: Number(row.total_amount) || 0,
    paidAmount: Number(row.paid_amount) || 0,
    remainingAmount: Number(row.remaining_amount) || 0,
    date: row.date,
    status: row.status,
    saleId: row.sale_id || undefined,
    notes: row.notes || undefined,
    payments: row.payments || [],
    isCancelled: Boolean(row.is_cancelled),
    cancelledAt: row.cancelled_at || undefined,
    cancelledBy: row.cancelled_by || undefined,
    isDeleted: Boolean(row.is_deleted),
    deletedAt: row.deleted_at || undefined,
    deletedBy: row.deleted_by || undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function mapDailyReportToDB(r: DailyReport) {
  return {
    id: r.id,
    date: r.date,
    cash_amount: r.cashAmount,
    card_amount: r.cardAmount,
    pos_amount: r.posAmount,
    total_amount: r.totalAmount,
    is_manually_adjusted: r.isManuallyAdjusted,
    difference: r.difference,
    notes: r.notes || null,
    updated_by: r.updatedBy,
    updated_at: r.updatedAt,
  };
}

export function mapDBToDailyReport(row: any): DailyReport {
  return {
    id: row.id,
    date: row.date,
    cashAmount: Number(row.cash_amount) || 0,
    cardAmount: Number(row.card_amount) || 0,
    posAmount: Number(row.pos_amount) || 0,
    totalAmount: Number(row.total_amount) || 0,
    isManuallyAdjusted: Boolean(row.is_manually_adjusted),
    difference: Number(row.difference) || 0,
    notes: row.notes || undefined,
    updatedBy: row.updated_by,
    updatedAt: row.updated_at,
  };
}

export function mapExpenseToDB(e: Expense) {
  return {
    id: e.id,
    date: e.date,
    category: e.category,
    amount: e.amount,
    note: e.note || null,
    created_at: e.createdAt,
    created_by: e.createdBy,
  };
}

export function mapDBToExpense(row: any): Expense {
  return {
    id: row.id,
    date: row.date,
    category: row.category,
    amount: Number(row.amount) || 0,
    note: row.note || undefined,
    createdAt: row.created_at,
    createdBy: row.created_by,
  };
}

export function mapUserToDB(u: User) {
  return {
    id: u.id,
    username: u.username,
    password: u.password,
    name: u.name,
    role: u.role,
    is_active: u.isActive,
    created_at: u.createdAt,
  };
}

export function mapDBToUser(row: any): User {
  return {
    id: row.id,
    username: row.username,
    password: row.password,
    name: row.name,
    role: row.role,
    isActive: Boolean(row.is_active),
    createdAt: row.created_at,
  };
}

export function mapAuditLogToDB(l: AuditLog) {
  return {
    id: l.id,
    timestamp: l.timestamp,
    user_id: l.userId,
    username: l.username,
    action: l.action,
    details: l.details,
  };
}

export function mapDBToAuditLog(row: any): AuditLog {
  return {
    id: row.id,
    timestamp: row.timestamp,
    userId: row.user_id,
    username: row.username,
    action: row.action,
    details: row.details,
  };
}

export function mapCustomerAccountToDB(c: CustomerAccount) {
  return {
    id: c.id,
    name: c.name,
    phone: c.phone || null,
    balance: c.balance,
    total_deposited: c.totalDeposited,
    total_spent: c.totalSpent,
    total_withdrawn: c.totalWithdrawn ?? 0,
    opened_date: c.openedDate || (c.createdAt ? c.createdAt.slice(0, 10) : null),
    notes: c.notes || null,
    transactions: c.transactions || [],
    created_at: c.createdAt,
    updated_at: c.updatedAt,
    updated_by: c.updatedBy || null,
  };
}

export function mapCustomerAccountToLegacyDB(c: CustomerAccount) {
  return {
    id: c.id,
    name: c.name,
    phone: c.phone || null,
    balance: c.balance,
    total_deposited: c.totalDeposited,
    total_spent: c.totalSpent,
    notes: c.notes || null,
    transactions: c.transactions || [],
    created_at: c.createdAt,
    updated_at: c.updatedAt,
  };
}

export function mapDBToCustomerAccount(row: any): CustomerAccount {
  const txs: CustomerTransaction[] = Array.isArray(row.transactions) ? row.transactions : [];
  const fallbackOpened =
    row.opened_date ||
    (txs.length > 0 ? txs[txs.length - 1]?.date : undefined) ||
    (row.created_at ? String(row.created_at).slice(0, 10) : undefined);

  return {
    id: row.id,
    name: row.name,
    phone: row.phone || undefined,
    balance: Number(row.balance) || 0,
    totalDeposited: Number(row.total_deposited) || 0,
    totalSpent: Number(row.total_spent) || 0,
    totalWithdrawn: Number(row.total_withdrawn) || 0,
    openedDate: fallbackOpened,
    notes: row.notes || undefined,
    transactions: txs,
    createdAt: row.created_at || new Date().toISOString(),
    updatedAt: row.updated_at || new Date().toISOString(),
    updatedBy: row.updated_by || undefined,
  };
}

export function mapCustomerBalanceTxToDB(tx: CustomerTransaction, customerId: string, customerName: string) {
  return {
    id: tx.id,
    customer_id: customerId,
    customer_name: customerName,
    tx_type: tx.type,
    amount: Number(tx.amount) || 0,
    balance_before: Number(tx.balanceBefore) || 0,
    balance_after: Number(tx.balanceAfter) || 0,
    payment_method: tx.paymentMethod || null,
    product_id: tx.productId || null,
    product_name: tx.productName || null,
    quantity: tx.quantity ?? null,
    unit_price: tx.unitPrice ?? null,
    sale_id: tx.saleId || null,
    tx_date: tx.date,
    tx_time: tx.time || '00:00',
    note: tx.note || null,
    created_by: tx.createdBy || 'admin',
    idempotency_key: tx.idempotencyKey || null,
    created_at: tx.createdAt || new Date().toISOString(),
  };
}

export function mapDBToCustomerBalanceTx(row: any): CustomerTransaction {
  return {
    id: row.id,
    customerId: row.customer_id,
    customerName: row.customer_name,
    type: (row.tx_type || 'deposit') as CustomerTransactionType,
    amount: Number(row.amount) || 0,
    balanceBefore: row.balance_before !== null && row.balance_before !== undefined ? Number(row.balance_before) : undefined,
    balanceAfter: row.balance_after !== null && row.balance_after !== undefined ? Number(row.balance_after) : undefined,
    paymentMethod: row.payment_method || undefined,
    productId: row.product_id || undefined,
    productName: row.product_name || undefined,
    quantity: row.quantity !== null && row.quantity !== undefined ? Number(row.quantity) : undefined,
    unitPrice: row.unit_price !== null && row.unit_price !== undefined ? Number(row.unit_price) : undefined,
    saleId: row.sale_id || undefined,
    date: row.tx_date,
    time: row.tx_time || '00:00',
    note: row.note || undefined,
    createdBy: row.created_by || 'admin',
    idempotencyKey: row.idempotency_key || undefined,
    createdAt: row.created_at || new Date().toISOString(),
  };
}

export function mapDepoMovementToDB(m: DepoMovement) {
  return {
    id: m.id,
    movement_type: m.movementType,
    product_id: m.productId,
    product_name: m.productName,
    quantity_delta: Math.trunc(Number(m.quantityDelta) || 0),
    stock_before: m.stockBefore ?? null,
    stock_after: m.stockAfter ?? null,
    unit_price: m.unitPrice ?? null,
    total_amount: m.totalAmount ?? null,
    customer_name: m.customerName || null,
    reference_id: m.referenceId || null,
    count_id: m.countId || null,
    movement_date: m.date,
    movement_time: m.time || '00:00',
    source_label: m.sourceLabel || null,
    note: m.note || null,
    created_by: m.createdBy || 'admin',
    idempotency_key: m.idempotencyKey || null,
    created_at: m.createdAt || new Date().toISOString(),
  };
}

export function mapDBToDepoMovement(row: any): DepoMovement {
  return {
    id: row.id,
    movementType: (row.movement_type || 'manual_adjustment') as DepoMovementType,
    productId: row.product_id,
    productName: row.product_name,
    quantityDelta: Number(row.quantity_delta) || 0,
    stockBefore: row.stock_before !== null && row.stock_before !== undefined ? Number(row.stock_before) : undefined,
    stockAfter: row.stock_after !== null && row.stock_after !== undefined ? Number(row.stock_after) : undefined,
    unitPrice: row.unit_price !== null && row.unit_price !== undefined ? Number(row.unit_price) : undefined,
    totalAmount: row.total_amount !== null && row.total_amount !== undefined ? Number(row.total_amount) : undefined,
    customerName: row.customer_name || undefined,
    referenceId: row.reference_id || undefined,
    countId: row.count_id || undefined,
    date: row.movement_date,
    time: row.movement_time || '00:00',
    sourceLabel: row.source_label || undefined,
    note: row.note || undefined,
    createdBy: row.created_by || 'admin',
    idempotencyKey: row.idempotency_key || undefined,
    createdAt: row.created_at || new Date().toISOString(),
  };
}

export function mapInventoryCountToDB(c: InventoryCount) {
  return {
    id: c.id,
    count_number: c.countNumber,
    count_date: c.countDate,
    note: c.note || null,
    status: c.status,
    created_by: c.createdBy || 'admin',
    confirmed_by: c.confirmedBy || null,
    confirmed_at: c.confirmedAt || null,
    created_at: c.createdAt,
    updated_at: c.updatedAt,
  };
}

export function mapDBToInventoryCount(row: any, items: InventoryCountItem[] = []): InventoryCount {
  return {
    id: row.id,
    countNumber: row.count_number,
    countDate: row.count_date,
    note: row.note || undefined,
    status: (row.status || 'draft') as InventoryCountStatus,
    createdBy: row.created_by || 'admin',
    confirmedBy: row.confirmed_by || undefined,
    confirmedAt: row.confirmed_at || undefined,
    createdAt: row.created_at || new Date().toISOString(),
    updatedAt: row.updated_at || new Date().toISOString(),
    items,
  };
}

export function mapInventoryCountItemToDB(item: InventoryCountItem) {
  return {
    id: item.id,
    count_id: item.countId,
    product_id: item.productId,
    product_name: item.productName,
    system_qty: Math.trunc(Number(item.systemQty) || 0),
    real_qty: Math.max(0, Math.trunc(Number(item.realQty) || 0)),
    note: item.note || null,
    updated_at: item.updatedAt || new Date().toISOString(),
  };
}

export function mapDBToInventoryCountItem(row: any): InventoryCountItem {
  const systemQty = Number(row.system_qty) || 0;
  const realQty = Number(row.real_qty) || 0;
  return {
    id: row.id,
    countId: row.count_id,
    productId: row.product_id,
    productName: row.product_name,
    systemQty,
    realQty,
    difference:
      row.difference !== null && row.difference !== undefined
        ? Number(row.difference)
        : realQty - systemQty,
    note: row.note || undefined,
    updatedAt: row.updated_at || new Date().toISOString(),
  };
}

export function mapDBToDebtPayment(row: any) {
  return {
    id: row.id,
    debtId: row.debt_id,
    date: row.paid_at,
    paidAt: row.paid_at,
    amount: Number(row.amount) || 0,
    paymentMethod: (row.payment_method || 'naqd') as 'naqd' | 'kart' | 'pos' | 'kocurme',
    receivedBy: row.received_by || 'admin',
    note: row.note || undefined,
    isUpfront: Boolean(row.is_upfront),
    createdAt: row.created_at || new Date().toISOString(),
  };
}

export function mapDebtPaymentToDB(p: {
  id: string;
  debtId: string;
  amount: number;
  paymentMethod?: string;
  receivedBy?: string;
  paidAt?: string;
  date?: string;
  note?: string;
  isUpfront?: boolean;
  createdAt?: string;
}) {
  return {
    id: p.id,
    debt_id: p.debtId,
    amount: Number(p.amount) || 0,
    payment_method: (p.paymentMethod || 'naqd').toLowerCase(),
    received_by: p.receivedBy || 'admin',
    paid_at: p.paidAt || p.date || new Date().toISOString().slice(0, 10),
    note: p.note || null,
    is_upfront: Boolean(p.isUpfront),
    created_at: p.createdAt || new Date().toISOString(),
  };
}

export function applyAppSettingsRows(
  rows: { key: string; value: string }[],
  fallback: AppSettings
): AppSettings {
  const map: Record<string, string> = {};
  for (const r of rows) {
    if (r && r.key) map[r.key] = r.value ?? '';
  }

  const sizeRaw = map.logo_size;
  const logoSize: AppSettings['logoSize'] =
    sizeRaw === 'sm' || sizeRaw === 'md' || sizeRaw === 'lg' ? sizeRaw : fallback.logoSize;

  return {
    barName: map.app_name !== undefined && map.app_name !== '' ? map.app_name : fallback.barName,
    logoUrl: map.logo_url !== undefined ? map.logo_url || undefined : fallback.logoUrl,
    primaryColor: map.primary_color || fallback.primaryColor || '#E32636',
    logoSize,
    minStockThreshold:
      map.min_stock_threshold !== undefined
        ? Number(map.min_stock_threshold) || fallback.minStockThreshold
        : fallback.minStockThreshold,
    autoConfirmSales:
      map.auto_confirm_sales !== undefined
        ? map.auto_confirm_sales === 'true'
        : fallback.autoConfirmSales,
    enablePushNotifications:
      map.enable_push_notifications !== undefined
        ? map.enable_push_notifications === 'true'
        : fallback.enablePushNotifications,
  };
}

export function serializeSettingsToKV(s: AppSettings): { key: string; value: string }[] {
  return [
    { key: 'app_name', value: s.barName || 'Zal Barı' },
    { key: 'logo_url', value: s.logoUrl || '' },
    { key: 'primary_color', value: s.primaryColor || '#E32636' },
    { key: 'logo_size', value: s.logoSize || 'md' },
    { key: 'min_stock_threshold', value: String(s.minStockThreshold ?? 5) },
    { key: 'auto_confirm_sales', value: String(Boolean(s.autoConfirmSales)) },
    { key: 'enable_push_notifications', value: String(Boolean(s.enablePushNotifications)) },
  ];
}


