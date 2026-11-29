require('dotenv').config();
const express = require('express');
const crypto = require('crypto');
const cors = require('cors');
const path = require('path');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const SERVER_KEY = process.env.MIDTRANS_SERVER_KEY;
const IS_PROD = process.env.MIDTRANS_IS_PRODUCTION === 'true';
const MIDTRANS_BASE_URL = IS_PROD
    ? 'https://api.midtrans.com/v2'
    : 'https://api.sandbox.midtrans.com/v2';

const transactions = new Map();
const sseClients = new Set();

function broadcastPaidDonation(donationData) {
    const payload = `data: ${JSON.stringify(donationData)}\n\n`;
    for (const res of sseClients) {
        res.write(payload);
    }
}

// Route halaman overlay untuk TikTok LIVE Studio
app.get('/overlay', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'overlay.html'));
});

// Stream real-time (SSE)
app.get('/api/stream', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    // Keep-alive ping tiap 25 detik agar koneksi tidak putus oleh Nginx/Cloudflare
    const keepAlive = setInterval(() => {
        res.write(': ping\n\n');
    }, 25000);

    sseClients.add(res);
    req.on('close', () => {
        clearInterval(keepAlive);
        sseClients.delete(res);
    });
});

// Buat transaksi QRIS dinamis
app.post('/api/create-qris', async (req, res) => {
    try {
        const amount = parseInt(req.body.amount, 10);
        const sender = (req.body.sender || 'Anonim').trim().slice(0, 30);
        const message = (req.body.message || '').trim().slice(0, 150);

        if (isNaN(amount) || amount < 1000) {
            return res.status(400).json({ error: 'Minimal nominal Rp 1.000' });
        }

        const orderId = `VIVI-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`;
        const authString = Buffer.from(`${SERVER_KEY}:`).toString('base64');

        const response = await fetch(`${MIDTRANS_BASE_URL}/charge`, {
            method: 'POST',
            headers: {
                'Accept': 'application/json',
                'Content-Type': 'application/json',
                'Authorization': `Basic ${authString}`
            },
            body: JSON.stringify({
                payment_type: 'qris',
                transaction_details: {
                    order_id: orderId,
                    gross_amount: amount
                },
                qris: {
                    acquirer: 'gopay'
                },
                custom_field1: sender,
                custom_field2: message
            })
        });

        const data = await response.json();

        if (!response.ok || !data.actions) {
            return res.status(500).json({ error: 'Gagal membuat QRIS', detail: data });
        }

        const qrAction = data.actions.find(a => a.name === 'generate-qr-code');

        transactions.set(orderId, {
            orderId,
            amount,
            sender,
            message,
            status: 'PENDING',
            createdAt: Date.now()
        });

        return res.json({
            orderId,
            amount,
            qrImageUrl: qrAction ? qrAction.url : null,
            qrString: data.qr_string || null
        });
    } catch (err) {
        console.error('Error create-qris:', err);
        return res.status(500).json({ error: 'Terjadi kesalahan server' });
    }
});

// Cek status transaksi (fallback)
app.get('/api/status/:orderId', (req, res) => {
    const trx = transactions.get(req.params.orderId);
    if (!trx) return res.status(404).json({ error: 'Transaksi tidak ditemukan' });
    return res.json({ orderId: trx.orderId, status: trx.status });
});

// Webhook resmi dari Midtrans saat dana benar-benar masuk
app.post('/api/webhook/midtrans', (req, res) => {
    const {
        order_id,
        status_code,
        gross_amount,
        signature_key,
        transaction_status,
        fraud_status
    } = req.body;

    const rawSignature = `${order_id}${status_code}${gross_amount}${SERVER_KEY}`;
    const expectedSignature = crypto.createHash('sha512').update(rawSignature).digest('hex');

    if (signature_key !== expectedSignature) {
        return res.status(403).json({ error: 'Invalid signature' });
    }

    const trx = transactions.get(order_id);
    if (!trx) {
        return res.status(200).json({ message: 'Order ignored' });
    }

    const isPaid =
        (transaction_status === 'capture' && fraud_status === 'accept') ||
        transaction_status === 'settlement';

    if (isPaid && trx.status !== 'PAID') {
        trx.status = 'PAID';
        transactions.set(order_id, trx);

        broadcastPaidDonation({
            type: 'DONATION_PAID',
            orderId: trx.orderId,
            sender: trx.sender,
            amount: trx.amount,
            message: trx.message
        });
    }

    return res.status(200).json({ received: true });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`Server berjalan di http://localhost:${PORT}`);
    console.log(`URL Overlay Live: http://localhost:${PORT}/overlay`);
});
// Di dalam handler app.post('/api/create-qris', ...) pada server.js:
const { amount, sender, message, orderType, items, shipping } = req.body;

// Saat menyimpan ke Map/object orders:
orders.set(orderId, {
    orderId,
    amount: grossAmount,
    sender: cleanSender,
    message: cleanMessage,
    orderType: orderType || 'DONATION',
    items: items || [],
    shipping: shipping || null,
    status: 'PENDING',
    createdAt: new Date().toISOString()
});

// Opsional: Endpoint daftar pesanan e-commerce yang sudah lunas
app.get('/api/orders', (req, res) => {
    const paidOrders = Array.from(orders.values())
        .filter(o => o.orderType === 'ECOMMERCE' && o.status === 'PAID');
    res.json(paidOrders);
});