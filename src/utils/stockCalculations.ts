import {
  DepoMovement,
  InventoryCount,
  Product,
  ProductMovementLedgerEntry,
  PurchaseIntake,
  Sale,
  WarehousePeriodRow,
} from '../types';

export interface ProductStockInfo {
  product: Product;
  initialStock: number;
  totalPurchased: number;
  totalSold: number;
  adjustmentOffset: number;
  activeStock: number;
  isLowStock: boolean;
  minThreshold: number;
}

/**
 * Calculates stock details for a single product.
 * Active Stock = Initial Stock + Total Purchased - Total Sold + Adjustment Offset
 */
export function calculateProductStock(
  product: Product,
  purchases: PurchaseIntake[],
  sales: Sale[],
  defaultMinThreshold: number = 5
): ProductStockInfo {
  const minThreshold = product.minStockAlert ?? defaultMinThreshold;

  // Sum total purchased quantity for this product
  const totalPurchased = purchases
    .filter(p => p.productId === product.id)
    .reduce((sum, p) => sum + (Number(p.quantity) || 0), 0);

  // Sum total sold quantity for this product from active (non-cancelled) confirmed sales AND credit ('borc') sales immediately
  const totalSold = sales
    .filter(s => !s.isCancelled && (s.isConfirmed || s.paymentType === 'borc' || (Number(s.paymentSplit?.borc) || 0) > 0))
    .reduce((sum, s) => {
      const matchingQty = (s.items || [])
        .filter(i => i.productId === product.id)
        .reduce((itemSum, i) => itemSum + (Number(i.quantity) || 0), 0);
      return sum + matchingQty;
    }, 0);

  const initialStock = Number(product.initialStock) || 0;
  const adjustmentOffset = Number(product.adjustmentOffset) || 0;
  const activeStock = initialStock + totalPurchased - totalSold + adjustmentOffset;

  return {
    product,
    initialStock,
    totalPurchased,
    totalSold,
    adjustmentOffset,
    activeStock,
    isLowStock: activeStock <= minThreshold,
    minThreshold,
  };
}

/**
 * Calculates stock details for all products.
 */
export function calculateAllProductStocks(
  products: Product[],
  purchases: PurchaseIntake[],
  sales: Sale[],
  defaultMinThreshold: number = 5
): Record<string, ProductStockInfo> {
  const result: Record<string, ProductStockInfo> = {};
  for (const product of products) {
    result[product.id] = calculateProductStock(product, purchases, sales, defaultMinThreshold);
  }
  return result;
}

/**
 * Filters out products that have active stock <= threshold.
 */
export function getLowStockProducts(
  products: Product[],
  purchases: PurchaseIntake[],
  sales: Sale[],
  defaultMinThreshold: number = 5
): ProductStockInfo[] {
  const all = calculateAllProductStocks(products, purchases, sales, defaultMinThreshold);
  return Object.values(all).filter(item => item.isLowStock);
}

export interface DepoLedgerSummary {
  movements: DepoMovement[];
  normalSaleOutQty: number;
  balanceProductOutQty: number;
  purchaseInQty: number;
  manualAdjustmentNetDelta: number;
  inventoryCountAdjustmentNetDelta: number;
  counts: {
    normal_sale_out: number;
    balance_product_out: number;
    purchase_in: number;
    manual_adjustment: number;
    inventory_count_adjustment: number;
  };
}

/**
 * Builds unified Depo movement history separated into authoritative categories:
 * 1. Adi satışdan çıxan məhsullar (`normal_sale_out`)
 * 2. Balansdan çıxan məhsullar (`balance_product_out` — 'Müştəri balansından məhsul çıxarışı')
 * 3. Anbara daxil olan məhsullar (`purchase_in`)
 * 4. Əl ilə edilən depo düzəlişləri (`manual_adjustment`)
 * 5. Sayım (inventarizasiya) düzəlişləri (`inventory_count_adjustment`)
 */
export function buildDepoMovementsLedger(params: {
  purchases: PurchaseIntake[];
  sales: Sale[];
  manualAdjustments?: DepoMovement[];
}): DepoLedgerSummary {
  const { purchases, sales, manualAdjustments = [] } = params;
  const movements: DepoMovement[] = [];

  let normalSaleOutQty = 0;
  let balanceProductOutQty = 0;
  let purchaseInQty = 0;
  let manualAdjustmentNetDelta = 0;
  let inventoryCountAdjustmentNetDelta = 0;
  const counts = {
    normal_sale_out: 0,
    balance_product_out: 0,
    purchase_in: 0,
    manual_adjustment: 0,
    inventory_count_adjustment: 0,
  };

  // Index stored depo_movements by referenceId so we preserve DB stockBefore/stockAfter when available
  const storedByRef = new Map<string, DepoMovement>();
  for (const m of manualAdjustments) {
    if (m.referenceId) {
      storedByRef.set(`${m.movementType}:${m.referenceId}:${m.productId}`, m);
    }
  }

  // 1 & 2. Outbound movements from non-cancelled confirmed / credit sales
  for (const sale of sales) {
    if (sale.isCancelled) continue;
    if (!sale.isConfirmed && sale.paymentType !== 'borc' && !(Number(sale.paymentSplit?.borc) > 0)) continue;
    const isBalanceOut =
      sale.paymentType === 'balans' ||
      (sale.paymentType === 'qarisik' &&
        (Number(sale.paymentSplit?.balans) || 0) >= sale.totalAmount &&
        sale.totalAmount > 0);

    (sale.items || []).forEach((item, idx) => {
      const qty = Math.abs(Number(item.quantity) || 0);
      if (qty <= 0) return;

      const movementType = isBalanceOut ? 'balance_product_out' : 'normal_sale_out';
      if (isBalanceOut) {
        balanceProductOutQty += qty;
        counts.balance_product_out += 1;
      } else {
        normalSaleOutQty += qty;
        counts.normal_sale_out += 1;
      }

      const stored = storedByRef.get(`${movementType}:${sale.id}:${item.productId}`);

      movements.push({
        id: stored?.id || `dm-${sale.id}-${item.productId}-${idx}`,
        movementType,
        productId: item.productId,
        productName: item.productName,
        quantityDelta: -qty,
        stockBefore: stored?.stockBefore,
        stockAfter: stored?.stockAfter,
        unitPrice: Number(item.unitPrice) || 0,
        totalAmount: Number(item.totalPrice) || Math.round((Number(item.unitPrice) || 0) * qty * 100) / 100,
        customerName: sale.debtorName,
        referenceId: sale.id,
        date: sale.date,
        time: sale.time || '00:00',
        sourceLabel: isBalanceOut
          ? 'Müştəri balansından məhsul çıxarışı'
          : sale.paymentType === 'qarisik'
          ? 'Qarışıq satış'
          : `Adi satış (${sale.paymentType.toUpperCase()})`,
        note: isBalanceOut
          ? `${sale.debtorName ? `${sale.debtorName} · ` : ''}Müştəri balansından məhsul çıxarışı`
          : sale.debtorName
          ? `Müştəri: ${sale.debtorName}`
          : undefined,
        createdBy: sale.createdBy || 'isci',
        createdAt: sale.createdAt || `${sale.date}T${sale.time || '00:00'}:00.000Z`,
      });
    });
  }

  // 3. Warehouse intakes
  for (const pur of purchases) {
    const qty = Math.abs(Number(pur.quantity) || 0);
    if (qty <= 0) continue;
    purchaseInQty += qty;
    counts.purchase_in += 1;

    const stored = storedByRef.get(`purchase_in:${pur.id}:${pur.productId}`);

    movements.push({
      id: stored?.id || `dm-${pur.id}`,
      movementType: 'purchase_in',
      productId: pur.productId,
      productName: pur.productName,
      quantityDelta: qty,
      stockBefore: stored?.stockBefore,
      stockAfter: stored?.stockAfter,
      totalAmount: Number(pur.paidAmount) || 0,
      referenceId: pur.id,
      date: pur.date,
      time: stored?.time || (pur.createdAt || '').slice(11, 16) || '00:00',
      sourceLabel: 'Anbara mal qəbulu',
      note: pur.note,
      createdBy: pur.createdBy || 'admin',
      createdAt: pur.createdAt || `${pur.date}T00:00:00.000Z`,
    });
  }

  // 4 & 5. Manual & Inventory Count adjustments
  for (const adj of manualAdjustments) {
    if (adj.movementType === 'manual_adjustment') {
      const delta = Number(adj.quantityDelta) || 0;
      manualAdjustmentNetDelta += delta;
      counts.manual_adjustment += 1;

      movements.push({
        ...adj,
        sourceLabel: adj.sourceLabel || 'Admin düzəlişi',
      });
    } else if (adj.movementType === 'inventory_count_adjustment') {
      const delta = Number(adj.quantityDelta) || 0;
      inventoryCountAdjustmentNetDelta += delta;
      counts.inventory_count_adjustment += 1;

      movements.push({
        ...adj,
        sourceLabel: adj.sourceLabel || 'Sayım düzəlişi',
      });
    }
  }

  movements.sort((a, b) => {
    const dCmp = b.date.localeCompare(a.date);
    if (dCmp !== 0) return dCmp;
    const tCmp = (b.time || '').localeCompare(a.time || '');
    if (tCmp !== 0) return tCmp;
    return (b.createdAt || '').localeCompare(a.createdAt || '');
  });

  return {
    movements,
    normalSaleOutQty,
    balanceProductOutQty,
    purchaseInQty,
    manualAdjustmentNetDelta,
    inventoryCountAdjustmentNetDelta,
    counts,
  };
}

export interface WarehousePeriodSummary {
  rows: WarehousePeriodRow[];
  totals: {
    openingStock: number;
    receivedIn: number;
    soldOut: number;
    adjustmentDelta: number;
    closingStock: number;
    currentLiveStock: number;
  };
}

/**
 * Calculates per-product warehouse stock movements for any [startDate, endDate] period:
 * openingStock (before startDate), receivedIn, soldOut, adjustmentDelta, closingStock, and currentLiveStock.
 */
export function calculateWarehouseStockForPeriod(params: {
  products: Product[];
  purchases: PurchaseIntake[];
  sales: Sale[];
  depoMovements: DepoMovement[];
  startDate: string;
  endDate: string;
  searchQuery?: string;
}): WarehousePeriodSummary {
  const { products, purchases, sales, depoMovements, startDate, endDate, searchQuery = '' } = params;
  const rangeStart = startDate <= endDate ? startDate : endDate;
  const rangeEnd = startDate <= endDate ? endDate : startDate;
  const q = searchQuery.trim().toLowerCase();

  const activeSales = sales.filter(
    s => !s.isCancelled && (s.isConfirmed || s.paymentType === 'borc' || (Number(s.paymentSplit?.borc) || 0) > 0)
  );

  const filteredProducts = q
    ? products.filter(
        p =>
          p.name.toLowerCase().includes(q) ||
          (p.barcode || '').toLowerCase().includes(q) ||
          (p.category || '').toLowerCase().includes(q)
      )
    : products;

  const rows: WarehousePeriodRow[] = filteredProducts.map(product => {
    const liveInfo = calculateProductStock(product, purchases, sales);
    const currentLiveStock = liveInfo.activeStock;

    let allPurchaseQty = 0;
    let purchaseBefore = 0;
    let receivedIn = 0;

    for (const p of purchases) {
      if (p.productId !== product.id) continue;
      const qty = Math.abs(Number(p.quantity) || 0);
      allPurchaseQty += qty;
      if (p.date < rangeStart) {
        purchaseBefore += qty;
      } else if (p.date >= rangeStart && p.date <= rangeEnd) {
        receivedIn += qty;
      }
    }

    let allSoldQty = 0;
    let soldBefore = 0;
    let soldOut = 0;

    for (const sale of activeSales) {
      for (const item of sale.items || []) {
        if (item.productId !== product.id) continue;
        const qty = Math.abs(Number(item.quantity) || 0);
        if (qty <= 0) continue;
        allSoldQty += qty;
        if (sale.date < rangeStart) {
          soldBefore += qty;
        } else if (sale.date >= rangeStart && sale.date <= rangeEnd) {
          soldOut += qty;
        }
      }
    }

    let allAdjDelta = 0;
    let adjBefore = 0;
    let adjustmentDelta = 0;

    for (const m of depoMovements) {
      if (m.productId !== product.id) continue;
      if (m.movementType !== 'manual_adjustment' && m.movementType !== 'inventory_count_adjustment') continue;
      const delta = Number(m.quantityDelta) || 0;
      allAdjDelta += delta;
      if (m.date < rangeStart) {
        adjBefore += delta;
      } else if (m.date >= rangeStart && m.date <= rangeEnd) {
        adjustmentDelta += delta;
      }
    }

    // Anchor baseOpening against currentLiveStock so historical pre-migration data & post-migration offset align
    const allDatedDelta = allPurchaseQty - allSoldQty + allAdjDelta;
    const baseOpening = currentLiveStock - allDatedDelta;

    const openingStock = baseOpening + purchaseBefore - soldBefore + adjBefore;
    const closingStock = openingStock + receivedIn - soldOut + adjustmentDelta;

    return {
      product,
      openingStock,
      receivedIn,
      soldOut,
      adjustmentDelta,
      closingStock,
      currentLiveStock,
    };
  });

  rows.sort((a, b) => a.product.name.localeCompare(b.product.name, 'az'));

  const totals = rows.reduce(
    (acc, r) => ({
      openingStock: acc.openingStock + r.openingStock,
      receivedIn: acc.receivedIn + r.receivedIn,
      soldOut: acc.soldOut + r.soldOut,
      adjustmentDelta: acc.adjustmentDelta + r.adjustmentDelta,
      closingStock: acc.closingStock + r.closingStock,
      currentLiveStock: acc.currentLiveStock + r.currentLiveStock,
    }),
    {
      openingStock: 0,
      receivedIn: 0,
      soldOut: 0,
      adjustmentDelta: 0,
      closingStock: 0,
      currentLiveStock: 0,
    }
  );

  return { rows, totals };
}

/**
 * Builds an exact chronological movement ledger for a single product with running stockBefore -> stockAfter.
 * Returned newest-first for UI display.
 */
export function buildProductMovementHistory(params: {
  product: Product;
  purchases: PurchaseIntake[];
  sales: Sale[];
  depoMovements: DepoMovement[];
  inventoryCounts?: InventoryCount[];
}): ProductMovementLedgerEntry[] {
  const { product, purchases, sales, depoMovements, inventoryCounts = [] } = params;
  const countNumMap = new Map<string, string>();
  for (const c of inventoryCounts) {
    countNumMap.set(c.id, c.countNumber);
  }

  const storedMap = new Map<string, DepoMovement>();
  for (const m of depoMovements) {
    if (m.productId === product.id && m.referenceId) {
      storedMap.set(`${m.movementType}:${m.referenceId}`, m);
    }
  }

  type RawEvent = Omit<ProductMovementLedgerEntry, 'stockBefore' | 'stockAfter'>;
  const rawEvents: RawEvent[] = [];

  for (const pur of purchases) {
    if (pur.productId !== product.id) continue;
    const qty = Math.abs(Number(pur.quantity) || 0);
    if (qty <= 0) continue;
    const stored = storedMap.get(`purchase_in:${pur.id}`);
    rawEvents.push({
      id: stored?.id || `dm-${pur.id}`,
      productId: product.id,
      productName: product.name,
      operationType: 'purchase_in',
      operationLabel: 'Mal qəbulu',
      quantityDelta: qty,
      date: pur.date,
      time: stored?.time || (pur.createdAt || '').slice(11, 16) || '00:00',
      actor: pur.createdBy || 'admin',
      note: pur.note,
      referenceId: pur.id,
      createdAt: pur.createdAt || `${pur.date}T00:00:00.000Z`,
    });
  }

  for (const sale of sales) {
    if (sale.isCancelled) continue;
    if (!sale.isConfirmed && sale.paymentType !== 'borc' && !(Number(sale.paymentSplit?.borc) > 0)) continue;
    const isBalanceOut =
      sale.paymentType === 'balans' ||
      (sale.paymentType === 'qarisik' &&
        (Number(sale.paymentSplit?.balans) || 0) >= sale.totalAmount &&
        sale.totalAmount > 0);

    (sale.items || []).forEach((item, idx) => {
      if (item.productId !== product.id) return;
      const qty = Math.abs(Number(item.quantity) || 0);
      if (qty <= 0) return;

      const opType = isBalanceOut ? 'balance_product_out' : 'normal_sale_out';
      const stored = storedMap.get(`${opType}:${sale.id}`);

      rawEvents.push({
        id: stored?.id || `dm-${sale.id}-${product.id}-${idx}`,
        productId: product.id,
        productName: product.name,
        operationType: opType,
        operationLabel: isBalanceOut ? 'Balansdan çıxarış' : 'Satış',
        quantityDelta: -qty,
        date: sale.date,
        time: sale.time || '00:00',
        actor: sale.createdBy || 'isci',
        note: isBalanceOut
          ? `${sale.debtorName ? `${sale.debtorName} · ` : ''}Müştəri balansından çıxarış`
          : sale.debtorName
          ? `Müştəri: ${sale.debtorName} (${sale.paymentType.toUpperCase()})`
          : `Ödəniş: ${sale.paymentType.toUpperCase()}`,
        referenceId: sale.id,
        createdAt: sale.createdAt || `${sale.date}T${sale.time || '00:00'}:00.000Z`,
      });
    });
  }

  for (const m of depoMovements) {
    if (m.productId !== product.id) continue;
    if (m.movementType !== 'manual_adjustment' && m.movementType !== 'inventory_count_adjustment') continue;
    const isCount = m.movementType === 'inventory_count_adjustment';
    const cId = m.countId || (isCount ? m.referenceId : undefined);
    rawEvents.push({
      id: m.id,
      productId: product.id,
      productName: m.productName || product.name,
      operationType: m.movementType,
      operationLabel: isCount ? 'Sayım düzəlişi' : 'Admin düzəlişi',
      quantityDelta: Number(m.quantityDelta) || 0,
      date: m.date,
      time: m.time || '00:00',
      actor: m.createdBy || 'admin',
      note: m.note,
      referenceId: m.referenceId,
      countId: cId,
      countNumber: m.countNumber || (cId ? countNumMap.get(cId) : undefined),
      createdAt: m.createdAt || `${m.date}T${m.time || '00:00'}:00.000Z`,
    });
  }

  // Sort oldest-first chronologically to compute exact running stockBefore -> stockAfter
  rawEvents.sort((a, b) => {
    const dCmp = a.date.localeCompare(b.date);
    if (dCmp !== 0) return dCmp;
    const tCmp = (a.time || '').localeCompare(b.time || '');
    if (tCmp !== 0) return tCmp;
    return (a.createdAt || '').localeCompare(b.createdAt || '');
  });

  const liveStock = calculateProductStock(product, purchases, sales).activeStock;
  const totalDelta = rawEvents.reduce((sum, ev) => sum + ev.quantityDelta, 0);
  let running = liveStock - totalDelta;

  const computed: ProductMovementLedgerEntry[] = rawEvents.map(ev => {
    const stockBefore = running;
    const stockAfter = stockBefore + ev.quantityDelta;
    running = stockAfter;
    return {
      ...ev,
      stockBefore,
      stockAfter,
    };
  });

  return computed.reverse();
}

