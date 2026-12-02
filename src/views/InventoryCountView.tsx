import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ClipboardCheck,
  Plus,
  Search,
  Camera,
  Save,
  CheckCircle2,
  Trash2,
  Download,
  Lock,
  AlertTriangle,
  RefreshCw,
  X,
  History,
  ScanBarcode,
  ShieldAlert,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import { InventoryCount, InventoryCountItem } from '../types';
import { formatDateAZ, formatDateTimeAZ, getTodayISODate } from '../utils/dateUtils';
import { findProductByBarcode, normalizeBarcode } from '../utils/barcodeUtils';
import { playAlertSound, unlockAudioContext } from '../utils/notificationUtils';
import { exportInventoryCountToCSV } from '../utils/exportUtils';
import { BarcodeScannerModal } from '../components/BarcodeScannerModal';

export const InventoryCountView: React.FC = () => {
  const {
    products,
    inventoryCounts,
    getProductStock,
    createInventoryCountDraft,
    upsertInventoryCountItems,
    deleteInventoryCountDraft,
    confirmInventoryCount,
    currentUser,
    settings,
    showToast,
  } = useApp();

  const isAdmin = currentUser?.role === 'admin';
  const primaryColor = settings.primaryColor || '#E32636';

  const [subTab, setSubTab] = useState<'active' | 'history'>('active');
  const [selectedCountId, setSelectedCountId] = useState<string>(() => {
    const firstDraft = inventoryCounts.find(c => c.status === 'draft');
    return firstDraft?.id || inventoryCounts[0]?.id || '';
  });

  // Create draft modal
  const [isCreateModalOpen, setIsCreateModalOpen] = useState(false);
  const [newCountDate, setNewCountDate] = useState(getTodayISODate());
  const [newCountNote, setNewCountNote] = useState('');
  const [prefillAllProducts, setPrefillAllProducts] = useState(true);
  const [isCreating, setIsCreating] = useState(false);

  // Confirm modal
  const [isConfirmModalOpen, setIsConfirmModalOpen] = useState(false);
  const [isConfirming, setIsConfirming] = useState(false);
  const [confirmDeleteDraftId, setConfirmDeleteDraftId] = useState<string | null>(null);

  // Active draft local editor state
  const [draftItems, setDraftItems] = useState<InventoryCountItem[]>([]);
  const [draftNote, setDraftNote] = useState('');
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState(false);
  const [isSavingDraft, setIsSavingDraft] = useState(false);

  // Add product & search
  const [itemSearch, setItemSearch] = useState('');
  const [addProductId, setAddProductId] = useState(products[0]?.id || '');
  const [scanInput, setScanInput] = useState('');
  const [isScannerOpen, setIsScannerOpen] = useState(false);
  const [highlightedProductId, setHighlightedProductId] = useState<string | null>(null);

  const rowInputRefs = useRef<Record<string, HTMLInputElement | null>>({});

  // Keep selectedCountId valid
  useEffect(() => {
    if (inventoryCounts.length === 0) {
      if (selectedCountId) setSelectedCountId('');
      return;
    }
    const stillExists = inventoryCounts.some(c => c.id === selectedCountId);
    if (!stillExists) {
      const firstDraft = inventoryCounts.find(c => c.status === 'draft');
      setSelectedCountId(firstDraft?.id || inventoryCounts[0].id);
    }
  }, [inventoryCounts, selectedCountId]);

  useEffect(() => {
    if (!addProductId && products.length > 0) {
      setAddProductId(products[0].id);
    }
  }, [products, addProductId]);

  const selectedCount = useMemo(
    () => inventoryCounts.find(c => c.id === selectedCountId) || null,
    [inventoryCounts, selectedCountId]
  );

  // Hydrate editor whenever selected session changes or status flips
  useEffect(() => {
    if (!selectedCount) {
      setDraftItems([]);
      setDraftNote('');
      setHasUnsavedChanges(false);
      return;
    }
    setDraftItems(selectedCount.items || []);
    setDraftNote(selectedCount.note || '');
    setHasUnsavedChanges(false);
  }, [selectedCount?.id, selectedCount?.status, selectedCount?.updatedAt]);

  const isLocked = selectedCount?.status === 'confirmed';

  // Detect stock drift on draft items relative to live warehouse stock
  const driftedProductIds = useMemo(() => {
    if (!selectedCount || isLocked) return new Set<string>();
    const drifted = new Set<string>();
    for (const item of draftItems) {
      const liveQty = getProductStock(item.productId);
      if (liveQty !== item.systemQty) {
        drifted.add(item.productId);
      }
    }
    return drifted;
  }, [draftItems, getProductStock, selectedCount, isLocked]);

  // Stats for active session
  const sessionStats = useMemo(() => {
    let changedItems = 0;
    let surplusUnits = 0;
    let shortageUnits = 0;
    for (const item of draftItems) {
      const diff = (Number(item.realQty) || 0) - (Number(item.systemQty) || 0);
      if (diff !== 0) {
        changedItems += 1;
        if (diff > 0) surplusUnits += diff;
        else shortageUnits += Math.abs(diff);
      }
    }
    return {
      totalItems: draftItems.length,
      changedItems,
      surplusUnits,
      shortageUnits,
    };
  }, [draftItems]);

  // Live confirm preview using real-time stock
  const liveConfirmPreview = useMemo(() => {
    let changedItems = 0;
    let surplusUnits = 0;
    let shortageUnits = 0;
    for (const item of draftItems) {
      const liveSys = getProductStock(item.productId);
      const diff = (Number(item.realQty) || 0) - liveSys;
      if (diff !== 0) {
        changedItems += 1;
        if (diff > 0) surplusUnits += diff;
        else shortageUnits += Math.abs(diff);
      }
    }
    return { changedItems, surplusUnits, shortageUnits };
  }, [draftItems, getProductStock]);

  const filteredDraftItems = useMemo(() => {
    const q = itemSearch.trim().toLowerCase();
    if (!q) return draftItems;
    return draftItems.filter(it => {
      const prod = products.find(p => p.id === it.productId);
      return (
        it.productName.toLowerCase().includes(q) ||
        (prod?.barcode || '').toLowerCase().includes(q) ||
        (it.note || '').toLowerCase().includes(q)
      );
    });
  }, [draftItems, itemSearch, products]);

  const draftCountsTotal = inventoryCounts.filter(c => c.status === 'draft').length;
  const confirmedCountsTotal = inventoryCounts.filter(c => c.status === 'confirmed').length;

  const handleCreateDraft = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isCreating) return;
    setIsCreating(true);
    try {
      const res = await createInventoryCountDraft({
        countDate: newCountDate || getTodayISODate(),
        note: newCountNote.trim() || undefined,
        prefillAllProducts,
      });
      if (!res.success || !res.count) {
        showToast('error', res.error || 'Sayım qaralaması yaradılmadı.');
        return;
      }
      setSelectedCountId(res.count.id);
      setSubTab('active');
      setIsCreateModalOpen(false);
      setNewCountNote('');
      showToast('success', `${res.count.countNumber} sayım qaralaması yaradıldı.`);
    } finally {
      setIsCreating(false);
    }
  };

  const focusProductRow = (productId: string) => {
    setHighlightedProductId(productId);
    setTimeout(() => {
      const inputEl = rowInputRefs.current[productId];
      if (inputEl) {
        inputEl.focus();
        inputEl.select();
      }
    }, 60);
    setTimeout(() => {
      setHighlightedProductId(prev => (prev === productId ? null : prev));
    }, 2200);
  };

  const handleAddProductToDraft = (productId: string) => {
    if (!selectedCount || isLocked) return;
    const prod = products.find(p => p.id === productId);
    if (!prod) return;

    const existing = draftItems.find(it => it.productId === prod.id);
    if (existing) {
      focusProductRow(prod.id);
      showToast('info', `"${prod.name}" artıq sayım siyahısındadır — sətir seçildi.`);
      return;
    }

    const liveSys = getProductStock(prod.id);
    const newItem: InventoryCountItem = {
      id: `ici-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      countId: selectedCount.id,
      productId: prod.id,
      productName: prod.name,
      systemQty: liveSys,
      realQty: liveSys,
      difference: 0,
      updatedAt: new Date().toISOString(),
    };

    setDraftItems(prev => [newItem, ...prev]);
    setHasUnsavedChanges(true);
    focusProductRow(prod.id);
  };

  const handleScanBarcodeInCount = (rawCode: string) => {
    const clean = normalizeBarcode(rawCode);
    if (!clean) return;
    const matched = findProductByBarcode(products, clean);
    if (matched) {
      playAlertSound('success');
      handleAddProductToDraft(matched.id);
    } else {
      playAlertSound('warning');
      showToast('error', `"${rawCode.trim()}" barkodlu məhsul tapılmadı.`);
    }
  };

  const handleRealQtyChange = (itemId: string, val: string) => {
    if (isLocked) return;
    const parsed = Math.max(0, parseInt(val, 10) || 0);
    setDraftItems(prev =>
      prev.map(it =>
        it.id === itemId
          ? {
              ...it,
              realQty: parsed,
              difference: parsed - it.systemQty,
              updatedAt: new Date().toISOString(),
            }
          : it
      )
    );
    setHasUnsavedChanges(true);
  };

  const handleItemNoteChange = (itemId: string, val: string) => {
    if (isLocked) return;
    setDraftItems(prev =>
      prev.map(it => (it.id === itemId ? { ...it, note: val, updatedAt: new Date().toISOString() } : it))
    );
    setHasUnsavedChanges(true);
  };

  const handleRemoveDraftItem = (itemId: string) => {
    if (isLocked) return;
    setDraftItems(prev => prev.filter(it => it.id !== itemId));
    setHasUnsavedChanges(true);
  };

  const handleRefreshSystemQuantities = () => {
    if (isLocked) return;
    setDraftItems(prev =>
      prev.map(it => {
        const liveSys = getProductStock(it.productId);
        return {
          ...it,
          systemQty: liveSys,
          difference: it.realQty - liveSys,
          updatedAt: new Date().toISOString(),
        };
      })
    );
    setHasUnsavedChanges(true);
    showToast('info', 'Bütün sətirlərin sistem qalıqları canlı anbara uyğun yeniləndi.');
  };

  const handleSaveDraft = async (): Promise<boolean> => {
    if (!selectedCount || isLocked || isSavingDraft) return false;
    setIsSavingDraft(true);
    try {
      const res = await upsertInventoryCountItems(selectedCount.id, draftItems, draftNote);
      if (!res.success) {
        showToast('error', res.error || 'Qaralama saxlanılmadı.');
        return false;
      }
      setHasUnsavedChanges(false);
      showToast('success', `${selectedCount.countNumber} qaralaması yadda saxlanıldı.`);
      return true;
    } finally {
      setIsSavingDraft(false);
    }
  };

  const handleOpenConfirmModal = async () => {
    if (!selectedCount || isLocked || !isAdmin) return;
    if (draftItems.length === 0) {
      showToast('error', 'Boş sayım sessiyasını təsdiqləmək olmaz. Ən azı 1 məhsul əlavə edin.');
      return;
    }
    if (hasUnsavedChanges) {
      const savedOk = await handleSaveDraft();
      if (!savedOk) return;
    }
    setIsConfirmModalOpen(true);
  };

  const handleConfirmCount = async () => {
    if (!selectedCount || isConfirming || !isAdmin) return;
    setIsConfirming(true);
    try {
      const res = await confirmInventoryCount(selectedCount.id);
      if (!res.success) {
        showToast('error', res.error || 'Sayım təsdiqlənmədi.');
        return;
      }
      setIsConfirmModalOpen(false);
      showToast(
        'success',
        `${selectedCount.countNumber} təsdiqləndi! ${res.adjustedCount || 0} məhsul stoku yeniləndi.`
      );
    } finally {
      setIsConfirming(false);
    }
  };

  const handleDeleteDraft = async (countId: string) => {
    const res = await deleteInventoryCountDraft(countId);
    if (!res.success) {
      showToast('error', res.error || 'Qaralama silinmədi.');
      return;
    }
    setConfirmDeleteDraftId(null);
    showToast('success', 'Sayım qaralaması silindi.');
  };

  const summarizeCountHistory = (c: InventoryCount) => {
    let changed = 0;
    let surplus = 0;
    let shortage = 0;
    for (const it of c.items || []) {
      const diff = (Number(it.realQty) || 0) - (Number(it.systemQty) || 0);
      if (diff !== 0) {
        changed += 1;
        if (diff > 0) surplus += diff;
        else shortage += Math.abs(diff);
      }
    }
    return { total: (c.items || []).length, changed, surplus, shortage };
  };

  const buildCurrentPreviewCount = (): InventoryCount | null => {
    if (!selectedCount) return null;
    return {
      ...selectedCount,
      note: draftNote.trim() || undefined,
      items: draftItems,
    };
  };

  return (
    <div className="space-y-6 pb-12 max-w-7xl mx-auto">
      {/* Header */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 pb-4 border-b border-[#E5E5E5] dark:border-[#262626]">
        <div>
          <h2 className="text-xl sm:text-2xl font-bold text-[#171717] dark:text-white tracking-tight flex items-center gap-2.5">
            <span>Sayım (İnventarizasiya)</span>
            <span className="text-[11px] bg-[#E32636]/10 text-[#E32636] font-semibold px-2 py-0.5 rounded-[8px] border border-[#E32636]/20 whitespace-nowrap font-mono tabular-nums">
              {draftCountsTotal} qaralama · {confirmedCountsTotal} təsdiqli
            </span>
          </h2>
          <p className="text-xs sm:text-sm text-[#888888] mt-0.5">
            Faktiki anbar sayımı, artıq/çatışmazlıq fərqinin hesablanması və Admin təsdiqi ilə stokun yenilənməsi
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center p-1 bg-[#F5F5F5] dark:bg-[#222222] border border-[#E5E5E5] dark:border-[#262626] rounded-[10px] gap-1">
            <button
              type="button"
              onClick={() => setSubTab('active')}
              style={subTab === 'active' ? { backgroundColor: primaryColor } : undefined}
              className={`px-3 py-1.5 text-xs font-semibold rounded-[8px] transition-colors flex items-center gap-1.5 whitespace-nowrap ${
                subTab === 'active'
                  ? 'text-white shadow-xs'
                  : 'text-[#888888] hover:text-[#171717] dark:hover:text-white'
              }`}
            >
              <ClipboardCheck className="w-3.5 h-3.5" />
              <span>Aktiv Sayım Sessiyası</span>
            </button>
            <button
              type="button"
              onClick={() => setSubTab('history')}
              style={subTab === 'history' ? { backgroundColor: primaryColor } : undefined}
              className={`px-3 py-1.5 text-xs font-semibold rounded-[8px] transition-colors flex items-center gap-1.5 whitespace-nowrap ${
                subTab === 'history'
                  ? 'text-white shadow-xs'
                  : 'text-[#888888] hover:text-[#171717] dark:hover:text-white'
              }`}
            >
              <History className="w-3.5 h-3.5" />
              <span>Sayım Tarixçəsi ({inventoryCounts.length})</span>
            </button>
          </div>

          <button
            type="button"
            onClick={() => {
              setNewCountDate(getTodayISODate());
              setNewCountNote('');
              setPrefillAllProducts(true);
              setIsCreateModalOpen(true);
            }}
            style={{ backgroundColor: primaryColor }}
            className="px-4 py-2 text-xs font-semibold text-white rounded-[10px] transition-all hover:opacity-90 flex items-center gap-1.5 whitespace-nowrap shadow-xs min-h-[38px]"
          >
            <Plus className="w-4 h-4" />
            <span>Yeni Sayım Sessiyası</span>
          </button>
        </div>
      </div>

      {/* SUB-TAB: ACTIVE SESSION */}
      {subTab === 'active' && (
        <>
          {!selectedCount ? (
            <div className="py-16 px-6 text-center bg-white dark:bg-[#171717] rounded-[14px] border border-[#E5E5E5] dark:border-[#262626] space-y-4">
              <div className="w-12 h-12 rounded-[12px] bg-[#E32636]/10 text-[#E32636] flex items-center justify-center mx-auto border border-[#E32636]/20">
                <ClipboardCheck className="w-6 h-6" />
              </div>
              <div>
                <h3 className="text-base font-bold text-[#171717] dark:text-white">
                  Hələlik aktiv sayım sessiyası yoxdur
                </h3>
                <p className="text-xs text-[#888888] max-w-md mx-auto mt-1">
                  Yeni qaralama sayım sessiyası yaradaraq məhsulları tək-tək və ya hamısını birdən yoxlayın. Qaralama stok qalığını dəyişmir — yalnız Admin təsdiqlədikdən sonra tətbiq edilir.
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setNewCountDate(getTodayISODate());
                  setNewCountNote('');
                  setPrefillAllProducts(true);
                  setIsCreateModalOpen(true);
                }}
                style={{ backgroundColor: primaryColor }}
                className="px-5 py-2.5 text-xs font-semibold text-white rounded-[10px] inline-flex items-center gap-1.5 hover:opacity-90"
              >
                <Plus className="w-4 h-4" />
                <span>İlk Sayım Sessiyasını Başlat</span>
              </button>
            </div>
          ) : (
            <div className="space-y-4">
              {/* Session Header / Switcher Card */}
              <div className="p-4 sm:p-5 bg-white dark:bg-[#171717] rounded-[14px] border border-[#E5E5E5] dark:border-[#262626] space-y-4">
                <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                  <div className="flex flex-wrap items-center gap-3">
                    <div>
                      <label className="block text-[10px] font-semibold uppercase tracking-wider text-[#888888] mb-1">
                        Seçilmiş Sayım Sessiyası
                      </label>
                      <select
                        value={selectedCount.id}
                        onChange={e => setSelectedCountId(e.target.value)}
                        aria-label="Sayım sessiyasını seç"
                        className="px-3 py-2 text-xs sm:text-sm font-mono font-semibold rounded-[10px] border border-[#E5E5E5] dark:border-[#2E2E2E] bg-[#F5F5F5] dark:bg-[#222222] text-[#171717] dark:text-white focus:outline-none focus:ring-2 focus:ring-[#E32636]"
                      >
                        {inventoryCounts.map(c => (
                          <option key={c.id} value={c.id}>
                            {c.countNumber} · {formatDateAZ(c.countDate)} ({c.status === 'confirmed' ? 'Təsdiqlənmiş' : 'Qaralama'})
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className="pt-4">
                      {isLocked ? (
                        <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[10px] bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border border-emerald-500/25 text-xs font-semibold">
                          <Lock className="w-3.5 h-3.5" />
                          <span>Təsdiqlənmiş (Kilidli)</span>
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[10px] bg-amber-500/10 text-amber-700 dark:text-amber-300 border border-amber-500/25 text-xs font-semibold">
                          <span>Qaralama · Redaktə edilə bilər</span>
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Summary Metrics */}
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-center">
                    <div className="px-3 py-2 rounded-[10px] bg-[#FAFAFA] dark:bg-[#222222] border border-[#E5E5E5] dark:border-[#262626]">
                      <span className="text-[10px] text-[#888888] block">Məhsul</span>
                      <span className="text-sm font-mono tabular-nums font-bold text-[#171717] dark:text-white">
                        {sessionStats.totalItems}
                      </span>
                    </div>
                    <div className="px-3 py-2 rounded-[10px] bg-[#FAFAFA] dark:bg-[#222222] border border-[#E5E5E5] dark:border-[#262626]">
                      <span className="text-[10px] text-[#888888] block">Fərqli</span>
                      <span className="text-sm font-mono tabular-nums font-bold text-[#171717] dark:text-white">
                        {sessionStats.changedItems}
                      </span>
                    </div>
                    <div className="px-3 py-2 rounded-[10px] bg-emerald-500/10 border border-emerald-500/20">
                      <span className="text-[10px] text-emerald-700 dark:text-emerald-300 block">Artıq (+)</span>
                      <span className="text-sm font-mono tabular-nums font-bold text-emerald-600 dark:text-emerald-400">
                        +{sessionStats.surplusUnits}
                      </span>
                    </div>
                    <div className="px-3 py-2 rounded-[10px] bg-[#E32636]/10 border border-[#E32636]/20">
                      <span className="text-[10px] text-[#E32636] block">Çatışmazlıq (−)</span>
                      <span className="text-sm font-mono tabular-nums font-bold text-[#E32636]">
                        −{sessionStats.shortageUnits}
                      </span>
                    </div>
                  </div>
                </div>

                {/* Confirmed Lock Banner OR Draft Note & Controls */}
                {isLocked ? (
                  <div className="p-3.5 rounded-[10px] bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800/70 flex flex-wrap items-center justify-between gap-2 text-xs text-emerald-800 dark:text-emerald-200">
                    <div className="flex items-center gap-2">
                      <Lock className="w-4 h-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                      <span>
                        <strong>Təsdiqlənib · Redaktə edilə bilməz.</strong> Təsdiqləyən:{' '}
                        <strong className="font-mono">@{selectedCount.confirmedBy || 'admin'}</strong> ·{' '}
                        {formatDateTimeAZ(selectedCount.confirmedAt)}
                        {selectedCount.note ? ` · Qeyd: ${selectedCount.note}` : ''}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => exportInventoryCountToCSV(selectedCount)}
                      className="px-3 py-1.5 rounded-[8px] bg-white dark:bg-[#222222] border border-emerald-300 dark:border-emerald-700 text-emerald-800 dark:text-emerald-200 font-semibold flex items-center gap-1.5"
                    >
                      <Download className="w-3.5 h-3.5" />
                      <span>Excel / CSV</span>
                    </button>
                  </div>
                ) : (
                  <>
                    {/* Draft Session Note & Actions */}
                    <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 pt-2 border-t border-[#E5E5E5] dark:border-[#262626]">
                      <div className="flex-1">
                        <input
                          type="text"
                          value={draftNote}
                          onChange={e => {
                            setDraftNote(e.target.value);
                            setHasUnsavedChanges(true);
                          }}
                          placeholder="Sayım qeydi (məs: Ay sonu yoxlama, Soyuducu №1 və s.)"
                          className="w-full px-3.5 py-2 text-xs rounded-[10px] border border-[#E5E5E5] dark:border-[#2E2E2E] bg-[#F5F5F5] dark:bg-[#222222] text-[#171717] dark:text-white placeholder:text-[#888888] focus:outline-none focus:ring-2 focus:ring-[#E32636]"
                        />
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={handleSaveDraft}
                          disabled={isSavingDraft}
                          className="px-3.5 py-2 text-xs font-semibold rounded-[10px] bg-[#171717] dark:bg-[#222222] text-white border border-[#2E2E2E] hover:opacity-90 flex items-center gap-1.5 disabled:opacity-50 min-h-[38px]"
                        >
                          <Save className="w-3.5 h-3.5" />
                          <span>{isSavingDraft ? 'Saxlanır...' : hasUnsavedChanges ? 'Qaralamanı Saxla *' : 'Qaralamanı Saxla'}</span>
                        </button>

                        <button
                          type="button"
                          onClick={() => {
                            const preview = buildCurrentPreviewCount();
                            if (preview) exportInventoryCountToCSV(preview);
                          }}
                          className="px-3.5 py-2 text-xs font-semibold bg-white dark:bg-[#222222] border border-[#E5E5E5] dark:border-[#262626] hover:bg-[#F5F5F5] dark:hover:bg-[#2B2B2B] text-[#171717] dark:text-white rounded-[10px] flex items-center gap-1.5 min-h-[38px]"
                        >
                          <Download className="w-3.5 h-3.5 text-[#888888]" />
                          <span>CSV</span>
                        </button>

                        {(isAdmin || selectedCount.createdBy === currentUser?.username) && (
                          confirmDeleteDraftId === selectedCount.id ? (
                            <div className="inline-flex items-center gap-1 bg-[#E32636]/10 border border-[#E32636]/25 rounded-[10px] px-2 py-1">
                              <button
                                type="button"
                                onClick={() => handleDeleteDraft(selectedCount.id)}
                                className="px-2.5 py-1 text-[11px] font-semibold bg-[#E32636] text-white rounded-[8px]"
                              >
                                Təsdiqlə Sil
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteDraftId(null)}
                                className="px-2 py-1 text-[11px] font-semibold text-[#888888] hover:text-[#171717] dark:hover:text-white"
                              >
                                Ləğv
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteDraftId(selectedCount.id)}
                              className="px-3 py-2 text-xs font-semibold text-[#E32636] bg-[#E32636]/10 border border-[#E32636]/20 hover:bg-[#E32636]/15 rounded-[10px] flex items-center gap-1.5 min-h-[38px]"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                              <span>Qaralamanı Sil</span>
                            </button>
                          )
                        )}

                        {isAdmin && (
                          <button
                            type="button"
                            onClick={handleOpenConfirmModal}
                            style={{ backgroundColor: primaryColor }}
                            className="px-4 py-2 text-xs font-semibold text-white rounded-[10px] hover:opacity-90 flex items-center gap-1.5 shadow-xs min-h-[38px]"
                          >
                            <CheckCircle2 className="w-4 h-4" />
                            <span>Sayımı Təsdiqlə</span>
                          </button>
                        )}
                      </div>
                    </div>

                    {!isAdmin && (
                      <div className="p-3 rounded-[10px] bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/70 text-xs text-amber-800 dark:text-amber-200 flex items-center gap-2">
                        <ShieldAlert className="w-4 h-4 shrink-0 text-amber-600 dark:text-amber-400" />
                        <span>
                          Qaralama üzərində sayım məlumatlarını doldura və saxlaya bilərsiniz, lakin anbar qalıqlarını yeniləmək üçün sayımı yalnız <strong>Admin</strong> təsdiqləyə bilər.
                        </span>
                      </div>
                    )}

                    {/* Drift Alert */}
                    {driftedProductIds.size > 0 && (
                      <div className="p-3 rounded-[10px] bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/70 flex flex-wrap items-center justify-between gap-2 text-xs text-amber-800 dark:text-amber-200">
                        <div className="flex items-center gap-2">
                          <AlertTriangle className="w-4 h-4 shrink-0 text-amber-600 dark:text-amber-400" />
                          <span>
                            <strong>Diqqət:</strong> {driftedProductIds.size} məhsulun canlı anbar qalığı qaralama açıldıqdan sonra dəyişib. Təsdiqləmə zamanı cari canlı sistem qalığı əsas götürüləcək.
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={handleRefreshSystemQuantities}
                          className="px-3 py-1.5 rounded-[8px] bg-amber-600 hover:bg-amber-700 text-white font-semibold flex items-center gap-1.5"
                        >
                          <RefreshCw className="w-3.5 h-3.5" />
                          <span>Sistem qalıqlarını yenilə</span>
                        </button>
                      </div>
                    )}
                  </>
                )}
              </div>

              {/* Quick Add & Barcode Scanner Toolbar (Draft only) */}
              {!isLocked && (
                <div className="p-4 bg-white dark:bg-[#171717] rounded-[14px] border border-[#E5E5E5] dark:border-[#262626] grid grid-cols-1 lg:grid-cols-12 gap-3 items-center">
                  <form
                    onSubmit={e => {
                      e.preventDefault();
                      unlockAudioContext();
                      if (!scanInput.trim()) return;
                      handleScanBarcodeInCount(scanInput);
                      setScanInput('');
                    }}
                    className="lg:col-span-5 flex gap-2"
                  >
                    <div className="relative flex-1">
                      <ScanBarcode className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-[#E32636]" />
                      <input
                        type="text"
                        value={scanInput}
                        onChange={e => setScanInput(e.target.value)}
                        placeholder="Sayım üçün barkod skan edin..."
                        className="w-full pl-9 pr-3 py-2 text-xs font-mono rounded-[10px] border border-[#E5E5E5] dark:border-[#2E2E2E] bg-[#F5F5F5] dark:bg-[#222222] text-[#171717] dark:text-white placeholder:text-[#888888] focus:outline-none focus:ring-2 focus:ring-[#E32636]"
                      />
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        unlockAudioContext();
                        setIsScannerOpen(true);
                      }}
                      className="px-3 py-2 text-xs font-semibold rounded-[10px] bg-[#F5F5F5] dark:bg-[#222222] border border-[#E5E5E5] dark:border-[#2E2E2E] text-[#171717] dark:text-white hover:border-[#E32636]/50 flex items-center gap-1.5 shrink-0"
                    >
                      <Camera className="w-4 h-4 text-[#E32636]" />
                      <span>Kamera</span>
                    </button>
                  </form>

                  <div className="lg:col-span-4 flex gap-2">
                    <select
                      value={addProductId}
                      onChange={e => setAddProductId(e.target.value)}
                      aria-label="Sayıma məhsul əlavə et"
                      className="flex-1 px-3 py-2 text-xs rounded-[10px] border border-[#E5E5E5] dark:border-[#2E2E2E] bg-[#F5F5F5] dark:bg-[#222222] text-[#171717] dark:text-white"
                    >
                      {products.map(p => (
                        <option key={p.id} value={p.id}>
                          {p.name} (Qalıq: {getProductStock(p.id)})
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      onClick={() => handleAddProductToDraft(addProductId)}
                      className="px-3 py-2 text-xs font-semibold rounded-[10px] bg-[#171717] dark:bg-[#222222] border border-[#2E2E2E] text-white hover:opacity-90 shrink-0"
                    >
                      + Əlavə Et
                    </button>
                  </div>

                  <div className="lg:col-span-3 relative">
                    <Search className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-[#888888]" />
                    <input
                      type="text"
                      value={itemSearch}
                      onChange={e => setItemSearch(e.target.value)}
                      placeholder="Siyahıda axtar..."
                      className="w-full pl-8 pr-8 py-2 text-xs rounded-[10px] border border-[#E5E5E5] dark:border-[#2E2E2E] bg-[#F5F5F5] dark:bg-[#222222] text-[#171717] dark:text-white placeholder:text-[#888888]"
                    />
                    {itemSearch && (
                      <button
                        type="button"
                        onClick={() => setItemSearch('')}
                        className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[#888888]"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              )}

              {/* Items Table */}
              <div className="bg-white dark:bg-[#171717] rounded-[14px] border border-[#E5E5E5] dark:border-[#262626] overflow-hidden">
                {filteredDraftItems.length === 0 ? (
                  <div className="py-12 text-center text-xs text-[#888888]">
                    {draftItems.length === 0
                      ? 'Bu sayım sessiyasında hələ məhsul yoxdur. Yuxarıdan məhsul əlavə edin və ya barkod skan edin.'
                      : 'Axtarışa uyğun məhsul tapılmadı.'}
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs min-w-[780px]">
                      <thead className="bg-[#FAFAFA] dark:bg-[#141414] text-[10px] uppercase tracking-wider text-[#888888] border-b border-[#E5E5E5] dark:border-[#262626] font-semibold">
                        <tr>
                          <th className="py-3 px-4">Məhsul</th>
                          <th className="py-3 px-4 text-right">Sistem Qalığı</th>
                          <th className="py-3 px-4 text-center">Real Say</th>
                          <th className="py-3 px-4 text-center">Fərq (Real − Sistem)</th>
                          <th className="py-3 px-4">Qeyd</th>
                          {!isLocked && <th className="py-3 px-4 text-center">Sil</th>}
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#E5E5E5] dark:divide-[#262626]">
                        {filteredDraftItems.map(item => {
                          const diff = (Number(item.realQty) || 0) - (Number(item.systemQty) || 0);
                          const hasDrift = driftedProductIds.has(item.productId);
                          const liveQty = getProductStock(item.productId);
                          const isHighlighted = highlightedProductId === item.productId;

                          return (
                            <tr
                              key={item.id}
                              className={`transition-colors ${
                                isHighlighted
                                  ? 'bg-[#E32636]/10'
                                  : 'hover:bg-[#FAFAFA] dark:hover:bg-[#222222]/50'
                              }`}
                            >
                              <td className="py-2.5 px-4">
                                <div className="font-semibold text-[#171717] dark:text-white">
                                  {item.productName}
                                </div>
                                {hasDrift && (
                                  <div className="text-[10px] text-amber-600 dark:text-amber-400 font-mono">
                                    Canlı sistem qalığı: {liveQty} əd.
                                  </div>
                                )}
                              </td>
                              <td className="py-2.5 px-4 text-right font-mono tabular-nums font-semibold text-[#888888]">
                                {item.systemQty} əd.
                              </td>
                              <td className="py-2.5 px-4 text-center">
                                {isLocked ? (
                                  <span className="font-mono tabular-nums font-bold text-[#171717] dark:text-white">
                                    {item.realQty} əd.
                                  </span>
                                ) : (
                                  <input
                                    ref={el => {
                                      rowInputRefs.current[item.productId] = el;
                                    }}
                                    type="number"
                                    min="0"
                                    value={item.realQty}
                                    onChange={e => handleRealQtyChange(item.id, e.target.value)}
                                    aria-label={`${item.productName} real say`}
                                    className="w-24 px-2.5 py-2 text-center text-sm font-mono tabular-nums font-bold rounded-[8px] border border-[#E5E5E5] dark:border-[#2E2E2E] bg-[#F5F5F5] dark:bg-[#222222] text-[#171717] dark:text-white focus:outline-none focus:ring-2 focus:ring-[#E32636] min-h-[40px]"
                                  />
                                )}
                              </td>
                              <td className="py-2.5 px-4 text-center">
                                {diff > 0 ? (
                                  <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-[8px] bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border border-emerald-500/25 font-mono tabular-nums font-bold text-[11px]">
                                    +{diff} Artıq
                                  </span>
                                ) : diff < 0 ? (
                                  <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-[8px] bg-[#E32636]/10 text-[#E32636] border border-[#E32636]/25 font-mono tabular-nums font-bold text-[11px]">
                                    −{Math.abs(diff)} Çatışmazlıq
                                  </span>
                                ) : (
                                  <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-[8px] bg-[#F5F5F5] dark:bg-[#222222] text-[#888888] border border-[#E5E5E5] dark:border-[#2E2E2E] font-mono tabular-nums font-semibold text-[11px]">
                                    0 Uyğun
                                  </span>
                                )}
                              </td>
                              <td className="py-2.5 px-4">
                                {isLocked ? (
                                  <span className="text-[11px] text-[#888888]">{item.note || '—'}</span>
                                ) : (
                                  <input
                                    type="text"
                                    value={item.note || ''}
                                    onChange={e => handleItemNoteChange(item.id, e.target.value)}
                                    placeholder="Səbəb / qeyd..."
                                    className="w-full min-w-[140px] px-2.5 py-1.5 text-xs rounded-[8px] border border-[#E5E5E5] dark:border-[#2E2E2E] bg-[#F5F5F5] dark:bg-[#222222] text-[#171717] dark:text-white placeholder:text-[#888888]"
                                  />
                                )}
                              </td>
                              {!isLocked && (
                                <td className="py-2.5 px-4 text-center">
                                  <button
                                    type="button"
                                    onClick={() => handleRemoveDraftItem(item.id)}
                                    className="p-1.5 text-[#E32636] hover:bg-[#E32636]/10 rounded-[8px]"
                                    title="Sətirdən çıxar"
                                  >
                                    <Trash2 className="w-4 h-4" />
                                  </button>
                                </td>
                              )}
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>
          )}
        </>
      )}

      {/* SUB-TAB: HISTORY */}
      {subTab === 'history' && (
        <section className="bg-white dark:bg-[#171717] rounded-[14px] border border-[#E5E5E5] dark:border-[#262626] overflow-hidden">
          {inventoryCounts.length === 0 ? (
            <div className="py-12 text-center text-xs text-[#888888]">
              Hələlik heç bir sayım sessiyası yaradılmayıb.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs min-w-[780px]">
                <thead className="bg-[#FAFAFA] dark:bg-[#141414] text-[10px] uppercase tracking-wider text-[#888888] border-b border-[#E5E5E5] dark:border-[#262626] font-semibold">
                  <tr>
                    <th className="py-3 px-4">Sayım №</th>
                    <th className="py-3 px-4">Tarix</th>
                    <th className="py-3 px-4">Status</th>
                    <th className="py-3 px-4 text-center">Dəyişən / Cəmi</th>
                    <th className="py-3 px-4 text-right">Artıq (+)</th>
                    <th className="py-3 px-4 text-right">Çatışmazlıq (−)</th>
                    <th className="py-3 px-4">Qeyd / Məsul</th>
                    <th className="py-3 px-4 text-center">Əməliyyatlar</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E5E5E5] dark:divide-[#262626]">
                  {inventoryCounts.map(cnt => {
                    const st = summarizeCountHistory(cnt);
                    const isConfirmed = cnt.status === 'confirmed';
                    return (
                      <tr key={cnt.id} className="hover:bg-[#FAFAFA] dark:hover:bg-[#222222]/50 transition-colors">
                        <td className="py-3 px-4 font-mono font-bold text-[#171717] dark:text-white whitespace-nowrap">
                          {cnt.countNumber}
                        </td>
                        <td className="py-3 px-4 font-mono tabular-nums text-[#888888] whitespace-nowrap">
                          {formatDateAZ(cnt.countDate)}
                        </td>
                        <td className="py-3 px-4">
                          {isConfirmed ? (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-[8px] bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border border-emerald-500/20 text-[10px] font-semibold whitespace-nowrap">
                              <Lock className="w-3 h-3" />
                              <span>Təsdiqlənmiş</span>
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-[8px] bg-amber-500/10 text-amber-700 dark:text-amber-300 border border-amber-500/20 text-[10px] font-semibold whitespace-nowrap">
                              <span>Qaralama</span>
                            </span>
                          )}
                        </td>
                        <td className="py-3 px-4 text-center font-mono tabular-nums text-[#171717] dark:text-white">
                          <strong>{st.changed}</strong> / {st.total}
                        </td>
                        <td className="py-3 px-4 text-right font-mono tabular-nums font-bold text-emerald-600 dark:text-emerald-400">
                          +{st.surplus}
                        </td>
                        <td className="py-3 px-4 text-right font-mono tabular-nums font-bold text-[#E32636]">
                          −{st.shortage}
                        </td>
                        <td className="py-3 px-4 text-[11px] text-[#888888]">
                          <div className="truncate max-w-[200px]">{cnt.note || '—'}</div>
                          <div className="font-mono text-[10px]">
                            {isConfirmed
                              ? `Təsdiq: @${cnt.confirmedBy || 'admin'}`
                              : `Yaradan: @${cnt.createdBy}`}
                          </div>
                        </td>
                        <td className="py-3 px-4 text-center">
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => {
                                setSelectedCountId(cnt.id);
                                setSubTab('active');
                              }}
                              className="px-2.5 py-1 rounded-[8px] bg-[#F5F5F5] dark:bg-[#222222] border border-[#E5E5E5] dark:border-[#2E2E2E] hover:border-[#E32636]/50 text-[#171717] dark:text-white text-[11px] font-semibold"
                            >
                              {isConfirmed ? 'Bax' : 'Davam et'}
                            </button>
                            <button
                              type="button"
                              onClick={() => exportInventoryCountToCSV(cnt)}
                              className="p-1.5 rounded-[8px] bg-[#F5F5F5] dark:bg-[#222222] border border-[#E5E5E5] dark:border-[#2E2E2E] text-[#888888] hover:text-[#171717] dark:hover:text-white"
                              title="CSV yüklə"
                            >
                              <Download className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {/* Modal: Create Draft Session */}
      {isCreateModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 backdrop-blur-xs">
          <div className="bg-white dark:bg-[#171717] w-full max-w-md rounded-[14px] shadow-2xl border border-[#E5E5E5] dark:border-[#262626] overflow-hidden">
            <div className="px-6 py-4 border-b border-[#E5E5E5] dark:border-[#262626] flex items-center justify-between">
              <h3 className="text-base font-bold text-[#171717] dark:text-white">
                Yeni Sayım Sessiyası Aç
              </h3>
              <button
                type="button"
                onClick={() => setIsCreateModalOpen(false)}
                className="p-1.5 text-[#888888] hover:text-[#171717] dark:hover:text-white rounded-[8px]"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleCreateDraft} className="p-6 space-y-4">
              <div>
                <label className="block text-[11px] font-semibold text-[#888888] uppercase tracking-wider mb-1.5">
                  Sayım Tarixi *
                </label>
                <input
                  type="date"
                  required
                  value={newCountDate}
                  onChange={e => setNewCountDate(e.target.value)}
                  className="w-full px-3.5 py-2.5 text-sm font-mono rounded-[10px] border border-[#E5E5E5] dark:border-[#2E2E2E] bg-[#F5F5F5] dark:bg-[#222222] text-[#171717] dark:text-white"
                />
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-[#888888] uppercase tracking-wider mb-1.5">
                  Qeyd (İstəyə bağlı)
                </label>
                <input
                  type="text"
                  value={newCountNote}
                  onChange={e => setNewCountNote(e.target.value)}
                  placeholder="məs: Həftəlik anbar sayımı"
                  className="w-full px-3.5 py-2.5 text-sm rounded-[10px] border border-[#E5E5E5] dark:border-[#2E2E2E] bg-[#F5F5F5] dark:bg-[#222222] text-[#171717] dark:text-white"
                />
              </div>

              <label className="flex items-start gap-2.5 p-3 rounded-[10px] bg-[#FAFAFA] dark:bg-[#222222] border border-[#E5E5E5] dark:border-[#262626] cursor-pointer">
                <input
                  type="checkbox"
                  checked={prefillAllProducts}
                  onChange={e => setPrefillAllProducts(e.target.checked)}
                  className="mt-0.5 accent-[#E32636]"
                />
                <div className="text-xs">
                  <div className="font-semibold text-[#171717] dark:text-white">
                    Bütün mövcud məhsulları siyahıya avtomatik əlavə et ({products.length} məhsul)
                  </div>
                  <div className="text-[11px] text-[#888888] mt-0.5">
                    İşarəni götürsəniz, boş qaralama yaradılacaq və məhsulları skan edərək və ya seçərək əlavə edəcəksiniz.
                  </div>
                </div>
              </label>

              <div className="pt-3 border-t border-[#E5E5E5] dark:border-[#262626] flex justify-end gap-2">
                <button
                  type="button"
                  disabled={isCreating}
                  onClick={() => setIsCreateModalOpen(false)}
                  className="px-4 py-2 text-xs font-semibold text-[#888888] hover:text-[#171717] dark:hover:text-white rounded-[10px]"
                >
                  Ləğv et
                </button>
                <button
                  type="submit"
                  disabled={isCreating}
                  style={{ backgroundColor: primaryColor }}
                  className="px-5 py-2 text-xs font-semibold text-white rounded-[10px] hover:opacity-90 disabled:opacity-50"
                >
                  {isCreating ? 'Yaradılır...' : 'Qaralama Yarat'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal: Admin Confirm Inventory Count */}
      {isConfirmModalOpen && selectedCount && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 backdrop-blur-xs">
          <div className="bg-white dark:bg-[#171717] w-full max-w-md rounded-[14px] shadow-2xl border border-[#E5E5E5] dark:border-[#262626] overflow-hidden">
            <div className="px-6 py-4 border-b border-[#E5E5E5] dark:border-[#262626] flex items-center justify-between">
              <h3 className="text-base font-bold text-[#171717] dark:text-white flex items-center gap-2">
                <CheckCircle2 className="w-5 h-5 text-[#E32636]" />
                <span>Sayımı Təsdiqlə: {selectedCount.countNumber}</span>
              </h3>
              <button
                type="button"
                disabled={isConfirming}
                onClick={() => setIsConfirmModalOpen(false)}
                className="p-1.5 text-[#888888] hover:text-[#171717] dark:hover:text-white rounded-[8px]"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-6 space-y-4 text-xs">
              <p className="text-[#888888] leading-relaxed">
                Təsdiqləndikdən sonra fərqi olan bütün məhsulların canlı depo qalığı real sayıma uyğunlaşdırılacaq, hər məhsulun hərəkət tarixçəsinə <strong>Sayım düzəlişi</strong> qeydi yazılacaq və bu sessiya bir daha redaktə edilə bilməyəcək.
              </p>

              <div className="grid grid-cols-3 gap-2 text-center">
                <div className="p-3 rounded-[10px] bg-[#FAFAFA] dark:bg-[#222222] border border-[#E5E5E5] dark:border-[#262626]">
                  <span className="text-[10px] text-[#888888] block">Dəyişən məhsul</span>
                  <strong className="text-base font-mono tabular-nums text-[#171717] dark:text-white">
                    {liveConfirmPreview.changedItems}
                  </strong>
                </div>
                <div className="p-3 rounded-[10px] bg-emerald-500/10 border border-emerald-500/20">
                  <span className="text-[10px] text-emerald-700 dark:text-emerald-300 block">Artıq (+)</span>
                  <strong className="text-base font-mono tabular-nums text-emerald-600 dark:text-emerald-400">
                    +{liveConfirmPreview.surplusUnits}
                  </strong>
                </div>
                <div className="p-3 rounded-[10px] bg-[#E32636]/10 border border-[#E32636]/20">
                  <span className="text-[10px] text-[#E32636] block">Çatışmazlıq (−)</span>
                  <strong className="text-base font-mono tabular-nums text-[#E32636]">
                    −{liveConfirmPreview.shortageUnits}
                  </strong>
                </div>
              </div>

              <div className="pt-3 border-t border-[#E5E5E5] dark:border-[#262626] flex justify-end gap-2">
                <button
                  type="button"
                  disabled={isConfirming}
                  onClick={() => setIsConfirmModalOpen(false)}
                  className="px-4 py-2 text-xs font-semibold text-[#888888] hover:text-[#171717] dark:hover:text-white rounded-[10px]"
                >
                  Ləğv et
                </button>
                <button
                  type="button"
                  disabled={isConfirming}
                  onClick={handleConfirmCount}
                  style={{ backgroundColor: primaryColor }}
                  className="px-5 py-2 text-xs font-semibold text-white rounded-[10px] hover:opacity-90 disabled:opacity-50"
                >
                  {isConfirming ? 'Təsdiqlənir...' : 'Bəli, Stoku Yenilə və Bağla'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Barcode Scanner Modal */}
      <BarcodeScannerModal
        isOpen={isScannerOpen}
        onClose={() => setIsScannerOpen(false)}
        onScan={handleScanBarcodeInCount}
        title="Sayım Üçün Barkod Oxut"
      />
    </div>
  );
};
