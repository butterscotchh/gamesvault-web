import { useState, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { DragDropContext, Droppable, Draggable } from '@hello-pangea/dnd';
import { useAuth } from '../context/AuthContext';
import { Plus, Trash2, Edit, X, History, RefreshCw, GripVertical, Upload, Image as ImageIcon } from 'lucide-react';
import api from '../api/axios';
import toast from 'react-hot-toast';
import { isSafeExternalUrl, isSafeImageSrc, resolveImageUrl } from '../utils/url';

const MAX_IMAGE_SIZE = 10 * 1024 * 1024; // 10MB

const ACCEPTED_IMAGE_EXTENSIONS = [
  '.jpg', '.jpeg', '.jpe', '.jfif', '.pjpeg', '.pjp',
  '.png', '.apng', '.gif', '.webp', '.bmp', '.dib',
  '.tif', '.tiff', '.avif', '.heic', '.heif', '.ico',
  '.cur', '.svg', '.svgz',
];

const formatFileSize = (bytes) => {
  if (!bytes) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
};

const isValidImageFile = (file) => {
  if (!file) return false;
  if (file.type && file.type.toLowerCase().startsWith('image/')) return true;
  const lowerName = (file.name || '').toLowerCase();
  return ACCEPTED_IMAGE_EXTENSIONS.some((ext) => lowerName.endsWith(ext));
};

const MAX_INLINE_IMAGE_BYTES = 550 * 1024; // Keep compressed uploads safely under Firestore's 1MB doc limit
const INLINE_PASSTHROUGH_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/gif',
  'image/webp',
  'image/bmp',
  'image/avif',
]);

const canvasToBlob = (canvas, type, quality) =>
  new Promise((resolve) => canvas.toBlob(resolve, type, quality));

const loadDrawableImage = async (file) => {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file);
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        cleanup: () => bitmap.close?.(),
      };
    } catch {
      // Fall back to HTMLImageElement
    }
  }

  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      resolve({
        source: img,
        width: img.naturalWidth || img.width,
        height: img.naturalHeight || img.height,
        cleanup: () => URL.revokeObjectURL(url),
      });
    };
    img.onerror = (err) => {
      URL.revokeObjectURL(url);
      reject(err);
    };
    img.src = url;
  });
};

const compressImageForUpload = async (file) => {
  if (!file) return file;
  const mime = (file.type || '').toLowerCase();

  // Keep already-compact raster photos (including animated GIFs) intact
  if (mime === 'image/gif' && file.size <= 600 * 1024) return file;
  if (INLINE_PASSTHROUGH_TYPES.has(mime) && file.size <= 450 * 1024) return file;

  let drawable = null;
  try {
    drawable = await loadDrawableImage(file);
    const baseName = (file.name || 'product').replace(/\.[^/.]+$/, '');
    const maxDimensions = [1200, 960, 760];
    const qualities = [0.84, 0.72, 0.6, 0.48, 0.36];
    const outputTypes = ['image/webp', 'image/jpeg'];

    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) return file;

    for (const outType of outputTypes) {
      for (const maxDim of maxDimensions) {
        const scale = Math.min(1, maxDim / Math.max(drawable.width, drawable.height));
        const targetW = Math.max(1, Math.round(drawable.width * scale));
        const targetH = Math.max(1, Math.round(drawable.height * scale));
        canvas.width = targetW;
        canvas.height = targetH;

        ctx.clearRect(0, 0, targetW, targetH);
        if (outType === 'image/jpeg') {
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, targetW, targetH);
        }
        ctx.drawImage(drawable.source, 0, 0, targetW, targetH);

        for (const quality of qualities) {
          const blob = await canvasToBlob(canvas, outType, quality);
          if (!blob || blob.type !== outType) break;
          if (blob.size <= MAX_INLINE_IMAGE_BYTES) {
            const ext = outType === 'image/webp' ? '.webp' : '.jpg';
            return new File([blob], `${baseName}${ext}`, { type: outType });
          }
        }
      }
    }

    return file;
  } catch {
    return file;
  } finally {
    drawable?.cleanup?.();
  }
};

const ProductThumbnail = ({ src, alt, className = 'w-10 h-10', onLoadError }) => {
  const [failed, setFailed] = useState(false);
  const resolvedSrc = resolveImageUrl(src);

  useEffect(() => {
    setFailed(false);
  }, [resolvedSrc]);

  if (!resolvedSrc || !isSafeImageSrc(resolvedSrc) || failed) {
    return (
      <div
        className={`${className} flex items-center justify-center rounded border shrink-0`}
        style={{ background: '#f5f0eb', borderColor: '#d5c8b8', color: '#8a7a6a' }}
        aria-label="No image"
      >
        <ImageIcon className="w-4 h-4" />
      </div>
    );
  }

  return (
    <img
      src={resolvedSrc}
      alt={alt}
      className={`${className} object-cover rounded shrink-0`}
      onError={() => {
        setFailed(true);
        if (onLoadError) onLoadError();
      }}
    />
  );
};

const AdminPage = () => {
  const { logout } = useAuth();
  const navigate = useNavigate();
  const fileInputRef = useRef(null);
  const objectUrlRef = useRef(null);

  const [products, setProducts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState(null);
  const [saving, setSaving] = useState(false);
  const [savingOrder, setSavingOrder] = useState(false);

  // ─── LOGIN LOGS STATE ───
  const [logs, setLogs] = useState([]);
  const [logsLoading, setLogsLoading] = useState(false);
  const [logsFilter, setLogsFilter] = useState('all');
  const [showLogs, setShowLogs] = useState(false);

  // ─── FORM STATE (FILE UPLOAD ONLY) ───
  const [formData, setFormData] = useState({
    name: '',
    shopeeLink: '',
    tokopediaLink: '',
  });
  const [imageFile, setImageFile] = useState(null);
  const [imagePreview, setImagePreview] = useState('');
  const [previewBroken, setPreviewBroken] = useState(false);
  const [existingImage, setExistingImage] = useState('');
  const [removeImage, setRemoveImage] = useState(false);

  const revokeObjectPreview = () => {
    if (objectUrlRef.current) {
      URL.revokeObjectURL(objectUrlRef.current);
      objectUrlRef.current = null;
    }
  };

  useEffect(() => {
    return () => {
      revokeObjectPreview();
    };
  }, []);

  useEffect(() => {
    const loadProducts = async () => {
      try {
        const response = await api.get('/products');
        setProducts(response.data);
      } catch (error) {
        console.error('Error loading products:', error);
        toast.error('Gagal load produk!');
      } finally {
        setLoading(false);
      }
    };
    loadProducts();
  }, []);

  // ─── DRAG & DROP HANDLER ───
  const handleDragEnd = async (result) => {
    if (!result.destination) return;
    if (result.source.index === result.destination.index) return;

    const items = Array.from(products);
    const [reordered] = items.splice(result.source.index, 1);
    items.splice(result.destination.index, 0, reordered);

    const reorderedWithOrder = items.map((item, index) => ({
      ...item,
      order: index + 1,
    }));

    setProducts(reorderedWithOrder);

    setSavingOrder(true);
    try {
      const orders = reorderedWithOrder.map((item, index) => ({
        id: item.id,
        order: index + 1,
      }));

      await api.put('/products/order/bulk', { orders });
    } catch (error) {
      console.error('Error saving order:', error);
      toast.error('Gagal simpan urutan!');

      try {
        const response = await api.get('/products');
        setProducts(response.data);
      } catch {
        // Keep current UI list if reload also fails
      }
    } finally {
      setSavingOrder(false);
    }
  };

  // ─── LOAD LOGS ───
  const loadLogs = async (filter = 'all') => {
    setLogsLoading(true);
    try {
      const response = await api.get(`/admin/login-logs?filter=${encodeURIComponent(filter)}&limit=50`);
      setLogs(response.data);
    } catch (error) {
      console.error('Error loading logs:', error);
      toast.error('Gagal load login logs!');
    } finally {
      setLogsLoading(false);
    }
  };

  const handleShowLogs = () => {
    setShowLogs(true);
    loadLogs(logsFilter);
  };

  const handleFilterChange = (e) => {
    const filter = e.target.value;
    setLogsFilter(filter);
    loadLogs(filter);
  };

  const handleCleanupLogs = async () => {
    if (!window.confirm('Hapus log lebih dari 30 hari?')) return;
    try {
      const response = await api.delete('/admin/login-logs/cleanup');
      toast.success(`Berhasil hapus ${response.data.deleted} log!`);
      loadLogs(logsFilter);
    } catch (error) {
      console.error('Error cleaning logs:', error);
      toast.error('Gagal hapus log!');
    }
  };

  const handleInputChange = (e) => {
    setFormData({ ...formData, [e.target.name]: e.target.value });
  };

  const handleFileChange = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (!isValidImageFile(file)) {
      toast.error('Format file harus berupa foto/gambar!');
      e.target.value = '';
      return;
    }

    if (file.size > MAX_IMAGE_SIZE) {
      toast.error('Ukuran foto maksimal 10MB!');
      e.target.value = '';
      return;
    }

    revokeObjectPreview();
    const previewUrl = URL.createObjectURL(file);
    objectUrlRef.current = previewUrl;
    setImageFile(file);
    setImagePreview(previewUrl);
    setPreviewBroken(false);
    setRemoveImage(false);
  };

  const handleClearImage = () => {
    revokeObjectPreview();
    setImageFile(null);
    setImagePreview('');
    setPreviewBroken(false);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
    if (existingImage) {
      setRemoveImage(true);
    }
  };

  const resetForm = () => {
    revokeObjectPreview();
    setFormData({ name: '', shopeeLink: '', tokopediaLink: '' });
    setImageFile(null);
    setImagePreview('');
    setPreviewBroken(false);
    setExistingImage('');
    setRemoveImage(false);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
    setEditingId(null);
    setShowForm(false);
  };

  const handleAdd = () => {
    resetForm();
    setShowForm(true);
  };

  const handleEdit = (product) => {
    revokeObjectPreview();
    setFormData({
      name: product.name,
      shopeeLink: product.shopeeLink || '',
      tokopediaLink: product.tokopediaLink || '',
    });
    setImageFile(null);
    setExistingImage(product.image || '');
    setImagePreview(product.image || '');
    setPreviewBroken(false);
    setRemoveImage(false);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
    setEditingId(product.id);
    setShowForm(true);
  };

  const handleSubmit = async (e) => {
    e.preventDefault();

    const cleanName = formData.name.trim();
    const cleanShopee = formData.shopeeLink.trim();
    const cleanTokopedia = formData.tokopediaLink.trim();

    if (!cleanName) {
      toast.error('Nama produk wajib diisi!');
      return;
    }

    if (!cleanShopee && !cleanTokopedia) {
      toast.error('Minimal satu link (Shopee/Tokopedia) harus diisi!');
      return;
    }

    if (cleanShopee && !isSafeExternalUrl(cleanShopee)) {
      toast.error('Link Shopee harus diawali http:// atau https://');
      return;
    }

    if (cleanTokopedia && !isSafeExternalUrl(cleanTokopedia)) {
      toast.error('Link Tokopedia harus diawali http:// atau https://');
      return;
    }

    setSaving(true);
    try {
      const payload = new FormData();
      payload.append('name', cleanName);
      payload.append('shopeeLink', cleanShopee);
      payload.append('tokopediaLink', cleanTokopedia);

      if (imageFile) {
        const preparedFile = await compressImageForUpload(imageFile);
        payload.append('image', preparedFile);
      } else if (editingId && removeImage) {
        payload.append('removeImage', 'true');
      }

      if (editingId) {
        const response = await api.put(`/products/${editingId}`, payload);
        setProducts(products.map((p) => (p.id === editingId ? response.data : p)));
        toast.success('Produk berhasil diupdate!');
      } else {
        await api.post('/products', payload);
        const reloadResponse = await api.get('/products');
        setProducts(reloadResponse.data);
        toast.success('Produk berhasil ditambahkan!');
      }
      resetForm();
    } catch (error) {
      console.error('Error saving product:', error);
      toast.error(error.response?.data?.error || 'Gagal menyimpan produk!');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (id) => {
    if (!window.confirm('Yakin ingin menghapus produk ini?')) return;

    try {
      await api.delete(`/products/${id}`);
      const response = await api.get('/products');
      setProducts(response.data);
      toast.success('Produk berhasil dihapus!');
    } catch (error) {
      console.error('Error deleting product:', error);
      toast.error(error.response?.data?.error || 'Gagal menghapus produk!');
    }
  };

  const handleToggleSold = async (id) => {
    const product = products.find((p) => p.id === id);
    if (!product) return;

    try {
      const response = await api.put(`/products/${id}`, {
        name: product.name,
        shopeeLink: product.shopeeLink || '',
        tokopediaLink: product.tokopediaLink || '',
        isSold: !product.isSold,
      });
      setProducts(products.map((p) => (p.id === id ? { ...p, isSold: response.data.isSold } : p)));
      toast.success(`Produk ${response.data.isSold ? 'ditandai SOLD' : 'dibuka kembali'}`);
    } catch (error) {
      console.error('Error toggling sold status:', error);
      toast.error(error.response?.data?.error || 'Gagal mengubah status!');
    }
  };

  const handleLogout = () => {
    logout();
    navigate('/');
    toast.success('Logged out successfully');
  };

  const isEditing = editingId !== null;

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center" style={{ background: '#f5f0eb' }}>
        <div style={{ color: '#6a5a4a' }}>Loading products...</div>
      </div>
    );
  }

  return (
    <div className="min-h-screen" style={{ background: '#f5f0eb' }}>
      {/* Navbar Admin */}
      <nav className="border-b px-4 py-2" style={{ background: '#ffffff', borderColor: '#d5c8b8' }}>
        <div className="max-w-7xl mx-auto flex items-center justify-between flex-wrap gap-2">
          <div className="flex items-center gap-2">
            <span className="text-sm font-bold" style={{ color: '#2c2c2c' }}>Admin Panel</span>
            <span className="text-xs hidden sm:inline" style={{ color: '#8a7a6a' }}>| Manage Products</span>
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            <button onClick={() => navigate('/')} className="px-2 py-1 text-xs" style={{ color: '#4a3a2a' }}>Home</button>
            <button onClick={handleShowLogs} className="px-2 py-1 text-xs flex items-center gap-1" style={{ color: '#4a3a2a' }}>
              <History className="w-3 h-3" /> Logs
            </button>
            <button onClick={() => navigate('/admin/settings')} className="px-2 py-1 text-xs" style={{ color: '#4a3a2a' }}>Settings</button>
            <button onClick={handleLogout} className="px-2 py-1 text-xs" style={{ color: '#cc0000' }}>Logout</button>
          </div>
        </div>
      </nav>

      <div className="max-w-7xl mx-auto px-4 py-6">
        {/* Header */}
        <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 mb-4">
          <div>
            <h1 className="text-lg font-bold" style={{ color: '#2c2c2c' }}>Products</h1>
            <p className="text-xs" style={{ color: '#6a5a4a' }}>
              Drag <GripVertical className="w-3 h-3 inline" /> buat atur urutan carousel
            </p>
          </div>
          {!showForm && (
            <button onClick={handleAdd} className="flex items-center gap-1 px-3 py-1.5 text-xs shrink-0" style={{ background: '#2c2c2c', color: '#f5f0eb' }}>
              <Plus className="w-3.5 h-3.5" /> Add Product
            </button>
          )}
        </div>

        {/* Saving indicator */}
        {savingOrder && (
          <div className="mb-3 text-xs flex items-center gap-2" style={{ color: '#6a5a4a' }}>
            <RefreshCw className="w-3 h-3 animate-spin" />
            Menyimpan urutan...
          </div>
        )}

        {/* ─── LOGIN LOGS SECTION ─── */}
        {showLogs && (
          <div className="mb-6 border" style={{ background: '#ffffff', borderColor: '#d5c8b8' }}>
            <div className="p-3 border-b flex items-center justify-between flex-wrap gap-2" style={{ borderColor: '#d5c8b8', background: '#f5f0eb' }}>
              <div className="flex items-center gap-3">
                <History className="w-4 h-4" style={{ color: '#2c2c2c' }} />
                <span className="text-sm font-semibold" style={{ color: '#2c2c2c' }}>Login History</span>
                <select
                  value={logsFilter}
                  onChange={handleFilterChange}
                  className="text-xs px-2 py-1 border"
                  style={{ borderColor: '#d5c8b8', background: '#ffffff', color: '#2c2c2c' }}
                >
                  <option value="all">All</option>
                  <option value="success">Success</option>
                  <option value="failed">Failed</option>
                </select>
              </div>
              <div className="flex items-center gap-2">
                <button onClick={() => loadLogs(logsFilter)} className="p-1" style={{ color: '#4a3a2a' }} title="Refresh">
                  <RefreshCw className="w-3.5 h-3.5" />
                </button>
                <button onClick={handleCleanupLogs} className="px-2 py-1 text-[10px] border" style={{ borderColor: '#cc0000', color: '#cc0000' }}>
                  Cleanup
                </button>
                <button onClick={() => setShowLogs(false)} className="p-1" style={{ color: '#8a7a6a' }}>
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            <div className="max-h-80 overflow-y-auto">
              {logsLoading ? (
                <div className="p-6 text-center text-xs" style={{ color: '#8a7a6a' }}>Loading logs...</div>
              ) : logs.length === 0 ? (
                <div className="p-6 text-center text-xs" style={{ color: '#8a7a6a' }}>Belum ada log.</div>
              ) : (
                <table className="w-full text-sm">
                  <thead className="border-b" style={{ background: '#faf8f6', borderColor: '#ece3d8' }}>
                    <tr>
                      <th className="px-3 py-2 text-left text-xs font-medium" style={{ color: '#4a3a2a' }}>Status</th>
                      <th className="px-3 py-2 text-left text-xs font-medium" style={{ color: '#4a3a2a' }}>Username</th>
                      <th className="px-3 py-2 text-left text-xs font-medium" style={{ color: '#4a3a2a' }}>Time</th>
                    </tr>
                  </thead>
                  <tbody>
                    {logs.map((log) => (
                      <tr key={log.id} className="border-b" style={{ borderColor: '#ece3d8' }}>
                        <td className="px-3 py-2">
                          <span className="px-2 py-0.5 text-[10px] border" style={{
                            borderColor: log.success ? '#3b3833' : '#cc0000',
                            background: log.success ? '#3b3833' : 'transparent',
                            color: log.success ? '#f5f0eb' : '#cc0000',
                          }}>
                            {log.success ? 'SUCCESS' : 'FAILED'}
                          </span>
                        </td>
                        <td className="px-3 py-2 text-xs font-medium" style={{ color: '#2c2c2c' }}>{log.username}</td>
                        <td className="px-3 py-2 text-xs" style={{ color: '#6a5a4a' }}>
                          {new Date(log.timestamp).toLocaleString('id-ID')}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        )}

        {/* Form */}
        {showForm && (
          <div className="p-4 mb-4 border" style={{ background: '#ffffff', borderColor: '#d5c8b8' }}>
            <div className="flex items-center justify-between mb-3">
              <h2 className="text-sm font-semibold" style={{ color: '#2c2c2c' }}>
                {isEditing ? 'Edit Product' : 'Tambah Product Baru'}
              </h2>
              <button onClick={resetForm} className="p-1" style={{ color: '#8a7a6a' }}>
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleSubmit} className="space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium mb-1" style={{ color: '#4a3a2a' }}>
                    Nama Produk <span style={{ color: '#cc0000' }}>*</span>
                  </label>
                  <input
                    type="text"
                    name="name"
                    value={formData.name}
                    onChange={handleInputChange}
                    placeholder="Contoh: PSP 3000"
                    className="w-full px-3 py-1.5 border text-sm focus:outline-none focus:ring-1"
                    style={{ borderColor: '#d5c8b8', background: '#faf8f6', color: '#2c2c2c' }}
                    required
                    disabled={saving}
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium mb-1" style={{ color: '#4a3a2a' }}>
                    Upload Foto Produk
                  </label>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="image/*"
                    onChange={handleFileChange}
                    className="hidden"
                    disabled={saving}
                  />
                  <div
                    className="flex items-center gap-3 px-3 py-1.5 border"
                    style={{ borderColor: '#d5c8b8', background: '#faf8f6' }}
                  >
                    <ProductThumbnail
                      src={imagePreview}
                      alt={formData.name || 'Preview'}
                      className="w-10 h-10"
                      onLoadError={() => setPreviewBroken(true)}
                    />
                    <div className="flex-1 min-w-0">
                      {imageFile ? (
                        <>
                          <div className="text-xs truncate" style={{ color: '#2c2c2c' }}>{imageFile.name}</div>
                          <div className="text-[10px]" style={{ color: '#8a7a6a' }}>{formatFileSize(imageFile.size)}</div>
                        </>
                      ) : imagePreview ? (
                        <div className="text-xs" style={{ color: previewBroken ? '#cc0000' : '#6a5a4a' }}>
                          {previewBroken ? 'Foto tidak dapat dimuat — upload ulang' : 'Foto saat ini terpasang'}
                        </div>
                      ) : (
                        <div className="text-xs" style={{ color: '#8a7a6a' }}>Semua format foto (maks. 10MB)</div>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => fileInputRef.current?.click()}
                        disabled={saving}
                        className="flex items-center gap-1 px-2 py-1 border text-[11px]"
                        style={{ borderColor: '#2c2c2c', color: '#2c2c2c', background: '#ffffff' }}
                      >
                        <Upload className="w-3 h-3" />
                        {imagePreview ? 'Ganti' : 'Pilih'}
                      </button>
                      {imagePreview && (
                        <button
                          type="button"
                          onClick={handleClearImage}
                          disabled={saving}
                          className="p-1 border"
                          style={{ borderColor: '#d5c8b8', color: '#cc0000', background: '#ffffff' }}
                          title="Hapus foto"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                </div>
                <div>
                  <label className="block text-xs font-medium mb-1" style={{ color: '#4a3a2a' }}>Link Shopee</label>
                  <input
                    type="text"
                    name="shopeeLink"
                    value={formData.shopeeLink}
                    onChange={handleInputChange}
                    placeholder="https://shopee.co.id/..."
                    className="w-full px-3 py-1.5 border text-sm focus:outline-none focus:ring-1"
                    style={{ borderColor: '#d5c8b8', background: '#faf8f6', color: '#2c2c2c' }}
                    disabled={saving}
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium mb-1" style={{ color: '#4a3a2a' }}>Link Tokopedia</label>
                  <input
                    type="text"
                    name="tokopediaLink"
                    value={formData.tokopediaLink}
                    onChange={handleInputChange}
                    placeholder="https://tokopedia.com/..."
                    className="w-full px-3 py-1.5 border text-sm focus:outline-none focus:ring-1"
                    style={{ borderColor: '#d5c8b8', background: '#faf8f6', color: '#2c2c2c' }}
                    disabled={saving}
                  />
                </div>
              </div>
              <div className="flex justify-end gap-2">
                <button type="button" onClick={resetForm} disabled={saving} className="px-3 py-1.5 border text-xs" style={{ borderColor: '#d5c8b8', color: '#4a3a2a' }}>
                  Batal
                </button>
                <button type="submit" disabled={saving} className="px-3 py-1.5 text-xs disabled:opacity-50" style={{ background: '#2c2c2c', color: '#f5f0eb' }}>
                  {saving ? 'Menyimpan...' : isEditing ? 'Update Produk' : 'Simpan Produk'}
                </button>
              </div>
            </form>
          </div>
        )}

        {/* ─── LIST PRODUCTS ─── */}
        <DragDropContext onDragEnd={handleDragEnd}>
          <Droppable droppableId="products-list">
            {(provided) => (
              <div
                className="border"
                style={{ background: '#ffffff', borderColor: '#d5c8b8' }}
                {...provided.droppableProps}
                ref={provided.innerRef}
              >
                {/* Desktop Header */}
                <div className="hidden sm:flex items-center gap-2 px-3 py-2 border-b text-xs font-medium" style={{ background: '#f5f0eb', borderColor: '#d5c8b8', color: '#4a3a2a' }}>
                  <div className="w-6"></div>
                  <div className="w-8">#</div>
                  <div className="w-12">Image</div>
                  <div className="flex-1">Name</div>
                  <div className="w-16">Shopee</div>
                  <div className="w-20">Tokopedia</div>
                  <div className="w-20">Status</div>
                  <div className="w-20 text-right">Actions</div>
                </div>

                {products.length === 0 ? (
                  <div className="px-3 py-6 text-center text-xs" style={{ color: '#8a7a6a' }}>Belum ada produk.</div>
                ) : (
                  products.map((product, index) => (
                    <Draggable key={product.id} draggableId={product.id} index={index}>
                      {(provided, snapshot) => (
                        <div
                          ref={provided.innerRef}
                          {...provided.draggableProps}
                          className="border-b"
                          style={{
                            borderColor: '#ece3d8',
                            background: snapshot.isDragging ? '#faf8f6' : '#ffffff',
                            boxShadow: snapshot.isDragging ? '0 4px 12px rgba(0,0,0,0.1)' : 'none',
                            ...provided.draggableProps.style,
                          }}
                        >
                          {/* ─── DESKTOP ─── */}
                          <div className="hidden sm:flex items-center gap-2 px-3 py-2 hover:bg-gray-50">
                            <div
                              {...provided.dragHandleProps}
                              className="w-6 flex items-center justify-center cursor-grab active:cursor-grabbing"
                              style={{ color: '#8a7a6a' }}
                            >
                              <GripVertical className="w-4 h-4" />
                            </div>
                            <div className="w-8 text-xs" style={{ color: '#6a5a4a' }}>{index + 1}</div>
                            <div className="w-12">
                              <ProductThumbnail src={product.image} alt={product.name} className="w-10 h-10" />
                            </div>
                            <div className="flex-1 text-xs font-medium truncate" style={{ color: '#2c2c2c' }}>{product.name}</div>
                            <div className="w-16 text-xs">
                              {isSafeExternalUrl(product.shopeeLink) ? (
                                <a href={product.shopeeLink} target="_blank" rel="noopener noreferrer" style={{ color: '#cc0000' }}>Link</a>
                              ) : (
                                <span style={{ color: '#8a7a6a' }}>-</span>
                              )}
                            </div>
                            <div className="w-20 text-xs">
                              {isSafeExternalUrl(product.tokopediaLink) ? (
                                <a href={product.tokopediaLink} target="_blank" rel="noopener noreferrer" style={{ color: '#cc0000' }}>Link</a>
                              ) : (
                                <span style={{ color: '#8a7a6a' }}>-</span>
                              )}
                            </div>
                            <div className="w-20">
                              <button onClick={() => handleToggleSold(product.id)} className="px-2 py-0.5 text-[10px] border whitespace-nowrap" style={{ borderColor: product.isSold ? '#2c2c2c' : '#d5c8b8', background: product.isSold ? '#2c2c2c' : 'transparent', color: product.isSold ? '#f5f0eb' : '#4a3a2a' }}>
                                {product.isSold ? 'SOLD' : 'Active'}
                              </button>
                            </div>
                            <div className="w-20 flex items-center justify-end gap-1">
                              <button onClick={() => handleEdit(product)} className="p-1" style={{ color: '#4a3a2a' }}><Edit className="w-4 h-4" /></button>
                              <button onClick={() => handleDelete(product.id)} className="p-1" style={{ color: '#cc0000' }}><Trash2 className="w-4 h-4" /></button>
                            </div>
                          </div>

                          {/* ─── MOBILE ─── */}
                          <div className="sm:hidden flex items-start gap-2 px-3 py-3">
                            <div
                              {...provided.dragHandleProps}
                              className="shrink-0 pt-2 cursor-grab active:cursor-grabbing"
                              style={{ color: '#8a7a6a' }}
                            >
                              <GripVertical className="w-5 h-5" />
                            </div>
                            <span className="text-xs shrink-0 pt-2" style={{ color: '#6a5a4a' }}>{index + 1}.</span>
                            <ProductThumbnail src={product.image} alt={product.name} className="w-12 h-12" />
                            <div className="flex-1 min-w-0">
                              <div className="text-xs font-medium truncate" style={{ color: '#2c2c2c' }}>{product.name}</div>
                              <div className="flex flex-wrap items-center gap-1.5 mt-1">
                                {isSafeExternalUrl(product.shopeeLink) ? (
                                  <a href={product.shopeeLink} target="_blank" rel="noopener noreferrer" className="text-[10px]" style={{ color: '#cc0000' }}>Shopee</a>
                                ) : null}
                                {isSafeExternalUrl(product.tokopediaLink) ? (
                                  <a href={product.tokopediaLink} target="_blank" rel="noopener noreferrer" className="text-[10px]" style={{ color: '#cc0000' }}>Tokped</a>
                                ) : null}
                                {!isSafeExternalUrl(product.shopeeLink) && !isSafeExternalUrl(product.tokopediaLink) ? (
                                  <span className="text-[10px]" style={{ color: '#8a7a6a' }}>-</span>
                                ) : null}
                              </div>
                              <button onClick={() => handleToggleSold(product.id)} className="mt-1.5 px-2 py-0.5 text-[9px] border" style={{ borderColor: product.isSold ? '#2c2c2c' : '#d5c8b8', background: product.isSold ? '#2c2c2c' : 'transparent', color: product.isSold ? '#f5f0eb' : '#4a3a2a' }}>
                                {product.isSold ? 'SOLD' : 'Active'}
                              </button>
                            </div>
                            <div className="flex flex-col items-center gap-1 shrink-0">
                              <button onClick={() => handleEdit(product)} className="p-1" style={{ color: '#4a3a2a' }}><Edit className="w-3.5 h-3.5" /></button>
                              <button onClick={() => handleDelete(product.id)} className="p-1" style={{ color: '#cc0000' }}><Trash2 className="w-3.5 h-3.5" /></button>
                            </div>
                          </div>
                        </div>
                      )}
                    </Draggable>
                  ))
                )}
                {provided.placeholder}
              </div>
            )}
          </Droppable>
        </DragDropContext>

        <div className="mt-2 text-xs" style={{ color: '#8a7a6a' }}>
          Total: {products.length} produk
        </div>
      </div>
    </div>
  );
};

export default AdminPage;