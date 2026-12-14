const express = require('express');
const cors = require('cors');
require('dotenv').config();
const path = require('path');
const { Pool } = require('pg');
const crypto = require('crypto'); // 🟢 បន្ថែមសម្រាប់បង្កើត Secure Token

const app = express();
const PORT = process.env.PORT || 3000;

// តភ្ជាប់ជាមួយ Cloud Database (Neon PostgreSQL)
const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false }
});

app.use(cors());
app.use(express.json({ limit: '10mb' })); 
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// មុខងារបង្កើត និងត្រួតពិនិត្យតារាង Database
async function initDB() {
    try {
        await pool.query(`
            CREATE TABLE IF NOT EXISTS users (
                id SERIAL PRIMARY KEY,
                username VARCHAR(100) UNIQUE NOT NULL,
                password VARCHAR(255) NOT NULL,
                full_name VARCHAR(150) NOT NULL,
                role VARCHAR(50) NOT NULL DEFAULT 'Cashier',
                is_active BOOLEAN DEFAULT TRUE,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );

            CREATE TABLE IF NOT EXISTS products (
                id SERIAL PRIMARY KEY,
                barcode VARCHAR(100) UNIQUE,
                name VARCHAR(150) NOT NULL,
                price NUMERIC(10, 2) NOT NULL,
                cost_price NUMERIC(10, 2) DEFAULT 0,
                category VARCHAR(100) DEFAULT 'General',
                unit VARCHAR(50) DEFAULT 'ដប',
                stock_qty INT DEFAULT 0,
                image_url TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );

            -- 🟢 បន្ថែមតារាង categories សម្រាប់បង្កើត Category ថ្មី និងកំណត់ថាតើត្រូវបញ្ជូនទៅផ្ទះបាយឬអត់
            CREATE TABLE IF NOT EXISTS categories (
                id SERIAL PRIMARY KEY,
                name VARCHAR(100) UNIQUE NOT NULL,
                is_kitchen BOOLEAN DEFAULT FALSE,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );

            CREATE TABLE IF NOT EXISTS orders (
                id SERIAL PRIMARY KEY,
                cashier_id INT REFERENCES users(id),
                table_no VARCHAR(50),
                total_amount NUMERIC(10, 2) NOT NULL,
                payment_method VARCHAR(50),
                status VARCHAR(50) DEFAULT 'Customer_Pending',
                qr_paid BOOLEAN DEFAULT FALSE,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );

            CREATE TABLE IF NOT EXISTS order_items (
                id SERIAL PRIMARY KEY,
                order_id INT REFERENCES orders(id) ON DELETE CASCADE,
                product_id INT REFERENCES products(id),
                quantity INT NOT NULL,
                price NUMERIC(10, 2) NOT NULL
            );

            CREATE TABLE IF NOT EXISTS stock_in_history (
                id SERIAL PRIMARY KEY,
                product_id INT REFERENCES products(id) ON DELETE CASCADE,
                quantity_added INT NOT NULL,
                cost_price NUMERIC(10, 2) DEFAULT 0,
                note TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );

            -- 🟢 បន្ថែមតារាង tables សម្រាប់គ្រប់គ្រងតុ និង Session Token ការពារ QR Code
            CREATE TABLE IF NOT EXISTS tables (
                id SERIAL PRIMARY KEY,
                table_no VARCHAR(50) UNIQUE NOT NULL,
                session_token VARCHAR(255),
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);

        // 🛠️ បន្ថែមស្វ័យប្រវត្តិ (ALTER TABLE) ករណីតារាងមានស្រាប់តែខ្វះ Column ថ្មី ឬខ្វះ Unique Constraint
        await pool.query(`
            ALTER TABLE products ADD COLUMN IF NOT EXISTS cost_price NUMERIC(10, 2) DEFAULT 0;
            ALTER TABLE products ADD COLUMN IF NOT EXISTS unit VARCHAR(50) DEFAULT 'ដប';
            ALTER TABLE orders ADD COLUMN IF NOT EXISTS table_no VARCHAR(50);
            ALTER TABLE orders ADD COLUMN IF NOT EXISTS qr_paid BOOLEAN DEFAULT FALSE;
            ALTER TABLE orders ALTER COLUMN status SET DEFAULT 'Customer_Pending';
            ALTER TABLE tables ADD COLUMN IF NOT EXISTS session_token VARCHAR(255);
            ALTER TABLE categories ADD COLUMN IF NOT EXISTS is_kitchen BOOLEAN DEFAULT FALSE;
        `);

        // 🛠️ ធានាថា categories.name មាន UNIQUE constraint ទោះតារាងត្រូវបានបង្កើតពីមុនមកក៏ដោយ
        await pool.query(`
            DO $$
            BEGIN
                IF NOT EXISTS (
                    SELECT 1
                    FROM pg_constraint
                    WHERE conrelid = 'categories'::regclass
                      AND contype = 'u'
                      AND array_length(conkey, 1) = 1
                      AND (
                          SELECT attname
                          FROM pg_attribute
                          WHERE attrelid = 'categories'::regclass
                            AND attnum = conkey[1]
                      ) = 'name'
                ) THEN
                    ALTER TABLE categories ADD CONSTRAINT categories_name_unique UNIQUE (name);
                END IF;
            END
            $$;
        `);

        // 🟢 បញ្ចូល Category មូលដ្ឋានជាស្រេចប្រសិនបើមិនទាន់មាន
        await pool.query(`
            INSERT INTO categories (name, is_kitchen) VALUES 
            ('Food', TRUE),
            ('Coffee', FALSE),
            ('Tea', FALSE),
            ('Beverage', FALSE),
            ('General', FALSE)
            ON CONFLICT (name) DO NOTHING;
        `);

        console.log('✅ Database tables initialized successfully!');
    } catch (err) {
        console.error('❌ Database initialization error:', err);
    }
}

initDB();

// User Routes
const userRoutes = require('./routes/users');
app.use('/api/users', userRoutes);

// ================= CATEGORY APIs (ថ្មីសម្រាប់គ្រប់គ្រង Category & Kitchen) =================

app.get('/api/categories', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM categories ORDER BY id ASC');
        res.json({ success: true, data: result.rows });
    } catch (err) {
        console.error('Get Categories Error:', err);
        res.status(500).json({ success: false, error: 'Database error: ' + err.message });
    }
});

app.post('/api/categories', async (req, res) => {
    const { name, is_kitchen } = req.body;
    if (!name || name.trim() === '') {
        return res.status(400).json({ success: false, error: 'សូមបញ្ចូលឈ្មោះ Category!' });
    }

    try {
        const result = await pool.query(
            `INSERT INTO categories (name, is_kitchen) 
             VALUES ($1, $2) 
             ON CONFLICT (name) DO UPDATE SET is_kitchen = EXCLUDED.is_kitchen 
             RETURNING *`,
            [name.trim(), Boolean(is_kitchen)]
        );
        res.status(201).json({ success: true, data: result.rows[0] });
    } catch (err) {
        console.error('Save Category Error:', err);
        res.status(500).json({ success: false, error: 'Database error: ' + err.message });
    }
});

app.delete('/api/categories/:id', async (req, res) => {
    const { id } = req.params;
    try {
        await pool.query('DELETE FROM categories WHERE id = $1', [id]);
        res.json({ success: true, message: 'លុប Category បានជោគជ័យ' });
    } catch (err) {
        console.error('Delete Category Error:', err);
        res.status(500).json({ success: false, error: 'Database error: ' + err.message });
    }
});
// 🟢 ABA PayWay Callback / Webhook Endpoint
app.post('/api/webhooks/aba-payway', async (req, res) => {
    try {
        const payload = req.body || {};
        const status = String(payload.status ?? '');

        // តាមឯកសារ ABA PayWay ស្ថានភាពជោគជ័យជាទូទៅគឺ '0' ឬ '00'
        const isPaid = status === '0' || status === '00';
        if (!isPaid) {
            return res.status(200).json({ success: true, ignored: true, status });
        }

        // ឧទាហរណ៍៖ ប្រសិនបើផ្ញើ return_params ជា JSON string ដូចជា '{"table_no":"តុទី ១ (Table 1)","order_id":12}'
        let tableNo = payload.table_no || null;
        let orderId = payload.order_id || null;

        if (payload.return_params) {
            try {
                const parsed = typeof payload.return_params === 'string'
                    ? JSON.parse(payload.return_params)
                    : payload.return_params;
                tableNo = tableNo || parsed.table_no || null;
                orderId = orderId || parsed.order_id || null;
            } catch (_) {
                // បើ return_params ជា plain text ជា table_no
                if (!tableNo) tableNo = String(payload.return_params);
            }
        }

        if (!orderId && !tableNo) {
            return res.status(400).json({ success: false, error: 'Missing order_id or table_no in callback' });
        }

        let updatedRes;
        if (orderId) {
            updatedRes = await pool.query(
                `UPDATE orders SET qr_paid = TRUE WHERE id = $1 AND status != 'Paid' RETURNING *`,
                [orderId]
            );
        } else {
            updatedRes = await pool.query(
                `UPDATE orders SET qr_paid = TRUE WHERE table_no = $1 AND status != 'Paid' RETURNING *`,
                [tableNo]
            );
        }

        return res.status(200).json({
            success: true,
            updatedCount: updatedRes.rowCount,
            tran_id: payload.tran_id || null
        });
    } catch (err) {
        console.error('ABA PayWay Webhook Error:', err);
        return res.status(500).json({ success: false, error: 'Webhook processing error' });
    }
});

// ================= PRODUCT APIs =================

app.get('/api/products', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM products ORDER BY id DESC');
        res.json({ success: true, data: result.rows });
    } catch (err) {
        console.error('Get Products Error:', err);
        res.status(500).json({ success: false, error: 'Database error' });
    }
});

app.post('/api/products', async (req, res) => {
    const { barcode, name, price, cost_price, category, unit, image_url } = req.body;
    
    if (!name || price === undefined) {
        return res.status(400).json({ success: false, error: 'Name and Price are required' });
    }

    try {
        const result = await pool.query(
            `INSERT INTO products (barcode, name, price, cost_price, category, unit, stock_qty, image_url) 
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
            [
                barcode || null, 
                name, 
                parseFloat(price) || 0, 
                parseFloat(cost_price) || 0, 
                category || 'General', 
                unit || 'ដប', 
                0, 
                image_url || null
            ]
        );
        res.status(201).json({ success: true, data: result.rows[0] });
    } catch (dbErr) {
        console.error('Database Insert Product Error:', dbErr);
        res.status(500).json({ success: false, error: 'Database error: ' + dbErr.message });
    }
});

app.put('/api/products/:id', async (req, res) => {
    const { id } = req.params;
    const { barcode, name, price, cost_price, category, unit, image_url } = req.body;

    try {
        const result = await pool.query(
            `UPDATE products 
             SET barcode = $1, name = $2, price = $3, cost_price = $4, category = $5, unit = $6, image_url = $7 
             WHERE id = $8 RETURNING *`,
            [
                barcode || null, 
                name, 
                parseFloat(price) || 0, 
                parseFloat(cost_price) || 0, 
                category || 'General', 
                unit || 'ដប', 
                image_url || null, 
                id
            ]
        );
        res.json({ success: true, data: result.rows[0] });
    } catch (dbErr) {
        console.error('Database Update Product Error:', dbErr);
        res.status(500).json({ success: false, error: 'Database error: ' + dbErr.message });
    }
});

app.delete('/api/products/:id', async (req, res) => {
    const { id } = req.params;
    try {
        await pool.query('DELETE FROM products WHERE id = $1', [id]);
        res.json({ success: true, message: 'Product deleted successfully' });
    } catch (err) {
        console.error('Delete Product Error:', err);
        res.status(500).json({ success: false, error: 'Database error' });
    }
});

// 🗑️ API សម្រាប់លុបវិក្កយបត្រ និងបូកស្តុកសងវិញ
app.delete('/api/orders/:id', async (req, res) => {
    const { id } = req.params;
    const client = await pool.connect();

    try {
        await client.query('BEGIN');

        const itemsResult = await client.query('SELECT product_id, quantity FROM order_items WHERE order_id = $1', [id]);
        
        for (let item of itemsResult.rows) {
            if (item.product_id) {
                await client.query(
                    'UPDATE products SET stock_qty = stock_qty + $1 WHERE id = $2',
                    [item.quantity, item.product_id]
                );
            }
        }

        await client.query('DELETE FROM order_items WHERE order_id = $1', [id]);
        const deleteOrderRes = await client.query('DELETE FROM orders WHERE id = $1 RETURNING *', [id]);

        if (deleteOrderRes.rowCount === 0) {
            throw new Error('រកមិនឃើញវិក្កយបត្រនេះទេ។');
        }

        await client.query('COMMIT');
        res.json({ success: true, message: 'លុបវិក្កយបត្រ និងបូកស្តុកសងវិញបានជោគជ័យ!' });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Delete Order Error:', err);
        res.status(500).json({ success: false, error: err.message });
    } finally {
        client.release();
    }
});

// ================= INVENTORY / STOCK APIs =================

app.put('/api/inventory/:id/stock', async (req, res) => {
    const { id } = req.params;
    const { stock_qty } = req.body;
    try {
        const result = await pool.query(
            'UPDATE products SET stock_qty = $1 WHERE id = $2 RETURNING *',
            [parseInt(stock_qty) || 0, id]
        );
        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        console.error('Update Stock Error:', err);
        res.status(500).json({ success: false, error: 'Database error: ' + err.message });
    }
});

app.post('/api/inventory/stock-in', async (req, res) => {
    const { product_id, quantity_added, cost_price, note } = req.body;

    if (!product_id || !quantity_added || quantity_added <= 0) {
        return res.status(400).json({ success: false, error: 'Product ID and valid quantity are required' });
    }

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        const historyQuery = `
            INSERT INTO stock_in_history (product_id, quantity_added, cost_price, note, created_at)
            VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP)
            RETURNING *;
        `;
        const historyResult = await client.query(historyQuery, [
            product_id, 
            parseInt(quantity_added), 
            parseFloat(cost_price) || 0, 
            note || 'ស្តុកចូលថ្មី (Stock In)'
        ]);

        const updateProductQuery = `
            UPDATE products 
            SET stock_qty = stock_qty + $1 
            WHERE id = $2 
            RETURNING *;
        `;
        const productResult = await client.query(updateProductQuery, [parseInt(quantity_added), product_id]);

        if (productResult.rows.length === 0) {
            throw new Error('រកមិនឃើញផលិតផលនេះក្នុងប្រព័ន្ធទេ។');
        }

        await client.query('COMMIT');
        res.status(201).json({ 
            success: true, 
            message: 'បានបន្ថែមស្តុកចូលថ្មីដោយជោគជ័យ!', 
            data: {
                product: productResult.rows[0],
                stock_in_record: historyResult.rows[0]
            }
        });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Stock In Error:', err);
        res.status(500).json({ success: false, error: 'Database error: ' + err.message });
    } finally {
        client.release();
    }
});

app.get('/api/inventory', async (req, res) => {
    try {
        const result = await pool.query('SELECT id, name, price, cost_price, category, unit, stock_qty, image_url FROM products ORDER BY id DESC');
        res.json({ success: true, data: result.rows });
    } catch (err) {
        console.error('Get Inventory Error:', err);
        res.status(500).json({ success: false, error: 'Database error: ' + err.message });
    }
});

// 🪑 API សម្រាប់ទាញយកតុ Active Tables (ផ្អែកលើការមិនទាន់បង់ប្រាក់ Checkout)
app.get('/api/orders/active-tables', async (req, res) => {
    try {
        const query = `
            SELECT DISTINCT id, table_no, total_amount, status, created_at
            FROM orders
            WHERE payment_method IS NULL OR payment_method = ''
            ORDER BY id ASC
        `;
        const result = await pool.query(query);
        res.json({ success: true, data: result.rows });
    } catch (err) {
        console.error('Get Active Tables Error:', err);
        res.status(500).json({ success: false, error: 'Database error' });
    }
});

// 🌟 API សម្រាប់ទាញយកបញ្ជីតុទាំងអស់ដែលកំពុងមាន Order មិនទាន់បង់ប្រាក់
app.get('/api/orders/unpaid-all-tables', async (req, res) => {
    try {
        const query = `
            SELECT table_no, SUM(total_amount) as total_amount 
            FROM orders 
            WHERE status != 'Paid' OR status IS NULL
            GROUP BY table_no
        `;
        const result = await pool.query(query);
        res.json({ success: true, data: result.rows });
    } catch (err) {
        console.error('Error fetching unpaid all tables status:', err);
        res.status(500).json({ success: false, error: 'មិនអាចទាញយកទិន្នន័យស្ថានភាពតុបានទេ' });
    }
});

// 📦 API សម្រាប់ទាញយកមុខទំនិញលម្អិតតាម Order ID
app.get('/api/orders/:id/items', async (req, res) => {
    const { id } = req.params;
    try {
        const query = `
            SELECT p.id as product_id, p.name, oi.quantity, oi.price
            FROM order_items oi
            JOIN products p ON oi.product_id = p.id
            WHERE oi.order_id = $1
        `;
        const result = await pool.query(query, [id]);
        res.json({ success: true, items: result.rows });
    } catch (err) {
        console.error('Get Order Items Error:', err);
        res.status(500).json({ success: false, error: 'Database error' });
    }
});

// ================= ORDER & QR ORDERING APIs =================

// 🟢 0A. API សម្រាប់ឱ្យ sale.html ពិនិត្យស្ថានភាពបង់ប្រាក់តាម QR តាមតុ
app.get('/api/orders/qr-payment-status', async (req, res) => {
    const { table_no } = req.query;
    if (!table_no) {
        return res.status(400).json({ success: false, error: 'Table number is required' });
    }

    try {
        const result = await pool.query(
            `SELECT id, total_amount, qr_paid, status 
             FROM orders 
             WHERE table_no = $1 AND qr_paid = TRUE AND status != 'Paid'
             ORDER BY id ASC`,
            [table_no]
        );

        if (result.rows.length > 0) {
            const totalAmount = result.rows.reduce((sum, row) => sum + Number(row.total_amount || 0), 0);
            const orderIds = result.rows.map(row => row.id);
            return res.json({
                success: true,
                paid: true,
                order_id: orderIds.join(','),
                order_ids: orderIds,
                amount: totalAmount
            });
        }

        res.json({ success: true, paid: false });
    } catch (err) {
        console.error('Check QR Payment Status Error:', err);
        res.status(500).json({ success: false, error: 'Database error' });
    }
});

// 🟢 0B. API សម្រាប់សម្គាល់ថាភ្ញៀវបានបង់ប្រាក់តាម QR (ហៅពី Webhook / Payment Callback / ទំព័រភ្ញៀវ)
app.post('/api/orders/mark-qr-paid', async (req, res) => {
    const { table_no, order_id } = req.body;
    if (!table_no && !order_id) {
        return res.status(400).json({ success: false, error: 'table_no or order_id is required' });
    }

    try {
        let result;
        if (order_id) {
            result = await pool.query(
                `UPDATE orders SET qr_paid = TRUE WHERE id = $1 AND status != 'Paid' RETURNING *`,
                [order_id]
            );
        } else {
            result = await pool.query(
                `UPDATE orders SET qr_paid = TRUE WHERE table_no = $1 AND status != 'Paid' RETURNING *`,
                [table_no]
            );
        }

        res.json({
            success: true,
            updatedCount: result.rowCount,
            data: result.rows
        });
    } catch (err) {
        console.error('Mark QR Paid Error:', err);
        res.status(500).json({ success: false, error: 'Database error' });
    }
});

// 🟢 1. API សម្រាប់ផ្ទៀងផ្ទាត់ Table Session Token (ការពារ QR Code ថតទុកស្កែនពីក្រៅហាង)
app.get('/api/verify-table', async (req, res) => {
    try {
        const { table_no, token } = req.query;
        if (!table_no || !token) {
            return res.status(400).json({ success: false, error: 'Missing parameters' });
        }

        const result = await pool.query(
            'SELECT * FROM tables WHERE table_no = $1 AND session_token = $2',
            [table_no, token]
        );

        if (result.rows.length === 0) {
            return res.status(403).json({ 
                success: false, 
                error: 'QR Code នេះមិនមានសុពលភាព ឬត្រូវបានបិទរួចរាល់ហើយ!' 
            });
        }

        res.json({ success: true, message: 'Valid token' });
    } catch (err) {
        console.error('Verify Table Error:', err);
        res.status(500).json({ success: false, error: 'Server error' });
    }
});

// 🟢 2. API សម្រាប់បង្កើត ឬប្តូរ Token ថ្មី (Refresh QR Code)
app.post('/api/tables/refresh-token', async (req, res) => {
    try {
        const { table_no } = req.body;
        if (!table_no) {
            return res.status(400).json({ success: false, error: 'Table number is required' });
        }

        const newToken = crypto.randomBytes(32).toString('hex');

        await pool.query(`
            INSERT INTO tables (table_no, session_token, updated_at) 
            VALUES ($1, $2, CURRENT_TIMESTAMP)
            ON CONFLICT (table_no) 
            DO UPDATE SET session_token = $2, updated_at = CURRENT_TIMESTAMP
        `, [table_no, newToken]);

        const qrLink = `http://${req.headers.host}/customer-order.html?table=${encodeURIComponent(table_no)}&token=${newToken}`;

        res.json({ success: true, session_token: newToken, qr_link: qrLink });
    } catch (err) {
        console.error('Refresh Token Error:', err);
        res.status(500).json({ success: false, error: 'Server error' });
    }
});

// API សម្រាប់ប្តូរតុ (Transfer Table Items) 🟢 កែសម្រួលថ្មី
app.post('/api/orders/transfer-table', async (req, res) => {
    const { old_table_no, new_table_no } = req.body;
    if (!old_table_no || !new_table_no) {
        return res.status(400).json({ success: false, error: 'Missing table numbers' });
    }
    try {
        const query = `
            UPDATE orders 
            SET table_no = $1 
            WHERE table_no = $2 AND status != 'Paid'
        `;
        const result = await pool.query(query, [new_table_no, old_table_no]);
        res.json({ success: true, message: `បានប្តូរតុពី ${old_table_no} ទៅ ${new_table_no} បានជោគជ័យ`, updatedCount: result.rowCount });
    } catch (err) {
        console.error('Transfer Table Error:', err);
        res.status(500).json({ success: false, error: 'មិនអាចប្តូរតុបានទេ' });
    }
});

// 3. API សម្រាប់បង្កើត Order ថ្មីជានិច្ច
app.post('/api/orders', async (req, res) => {
    const { cashier_id, table_no, total_amount, payment_method, items } = req.body;
    
    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        const addedAmount = parseFloat(total_amount) || 0;
        const initialStatus = table_no ? 'Customer_Pending' : 'Pending';

        const orderQuery = `
            INSERT INTO orders (cashier_id, table_no, total_amount, payment_method, status, qr_paid, created_at) 
            VALUES ($1, $2, $3, $4, $5, FALSE, CURRENT_TIMESTAMP) 
            RETURNING id, total_amount, created_at, status
        `;
        const orderResult = await client.query(orderQuery, [
            cashier_id || null, 
            table_no || 'Walk-in', 
            addedAmount, 
            null, 
            initialStatus
        ]);
        const targetOrderId = orderResult.rows[0].id;

        if (items && items.length > 0) {
            for (let item of items) {
                const checkStock = await client.query('SELECT stock_qty, name FROM products WHERE id = $1', [item.id]);
                if (checkStock.rows.length === 0) {
                    throw new Error(`ទំនិញ ID ${item.id} មិនមានក្នុងប្រព័ន្ធទេ។`);
                }
                const currentStock = checkStock.rows[0].stock_qty || 0;
                if (currentStock < item.quantity) {
                    throw new Error(`ទំនិញ "${checkStock.rows[0].name}" ក្នុងស្តុកសល់តែ ${currentStock} ប៉ុណ្ណោះ!`);
                }
                
                await client.query(
                    'UPDATE products SET stock_qty = stock_qty - $1 WHERE id = $2',
                    [item.quantity, item.id]
                );

                await client.query(
                    `INSERT INTO order_items (order_id, product_id, quantity, price) VALUES ($1, $2, $3, $4)`,
                    [targetOrderId, item.id, item.quantity, item.price]
                );
            }
        }

        await client.query('COMMIT');
        res.status(201).json({ 
            success: true, 
            message: 'Order created successfully', 
            order: { id: targetOrderId } 
        });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(400).json({ success: false, error: err.message });
    } finally {
        client.release();
    }
});

// 4. API សម្រាប់ទាញយកគ្រប់ Order ទាំងអស់ដែលមិនទាន់បង់ប្រាក់តាមតុ (សម្រាប់ Cashier គិតលុយរួម)
app.get('/api/orders/unpaid-by-table', async (req, res) => {
    const { table_no } = req.query;
    if (!table_no) {
        return res.status(400).json({ success: false, error: 'Table number is required' });
    }

    try {
        const ordersQuery = `
            SELECT id FROM orders 
            WHERE table_no = $1 AND (payment_method IS NULL OR payment_method = '')
            ORDER BY id ASC
        `;
        const ordersRes = await pool.query(ordersQuery, [table_no]);
        const orderIds = ordersRes.rows.map(row => row.id);

        if (orderIds.length === 0) {
            return res.json({ success: true, order_ids: [], items: [] });
        }

        const itemsQuery = `
            SELECT p.id as product_id, p.name, oi.quantity, oi.price
            FROM order_items oi
            JOIN products p ON oi.product_id = p.id
            WHERE oi.order_id = ANY($1::int[])
        `;
        const itemsRes = await pool.query(itemsQuery, [orderIds]);

        res.json({ success: true, order_ids: orderIds, items: itemsRes.rows });
    } catch (err) {
        console.error('Get Unpaid Orders By Table Error:', err);
        res.status(500).json({ success: false, error: 'Database error' });
    }
});

// 5. API សម្រាប់បង់ប្រាក់ Checkout គ្រប់ Orders ទាំងអស់របស់តុក្នុងពេលតែមួយ
app.post('/api/orders/pay-by-table', async (req, res) => {
    const { table_no, payment_method, total_amount, cashier_id } = req.body;
    if (!table_no) {
        return res.status(400).json({ success: false, error: 'Table number is required' });
    }

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        // អាប់ដេត Order ទាំងអស់របស់តុនេះឱ្យទៅជា 'Paid'
        const updateQuery = `
            UPDATE orders 
            SET payment_method = $1, status = 'Paid', qr_paid = CASE WHEN $1 = 'KHQR' THEN TRUE ELSE qr_paid END, cashier_id = COALESCE($2, cashier_id)
            WHERE table_no = $3 AND status != 'Paid'
            RETURNING id
        `;
        const updateRes = await client.query(updateQuery, [payment_method || 'Cash', cashier_id || null, table_no]);

        if (updateRes.rowCount === 0) {
            throw new Error('រកមិនឃើញ Order ដែលត្រូវបង់ប្រាក់សម្រាប់តុនេះទេ។');
        }

        // សម្អាត Session Token របស់តុនេះចោល (Invalidate QR Code)
        await client.query('UPDATE tables SET session_token = NULL WHERE table_no = $1', [table_no]);

        await client.query('COMMIT');
        res.json({ success: true, message: 'បានបង់ប្រាក់ និងបញ្ចប់វិក្កយបត្រតុនេះជោគជ័យ!', order_ids: updateRes.rows.map(r => r.id) });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Pay By Table Error:', err);
        res.status(500).json({ success: false, error: err.message });
    } finally {
        client.release();
    }
});

// 6. API សម្រាប់ Sales Dashboard (Customer Pending)
app.get('/api/orders/customer-pending', async (req, res) => {
    try {
        const orderQuery = `
            SELECT o.id, o.table_no, o.total_amount, o.payment_method, o.status, o.qr_paid, o.created_at
            FROM orders o
            WHERE o.status = 'Customer_Pending'
            ORDER BY o.id ASC
        `;
        const orderResult = await pool.query(orderQuery);
        const orders = orderResult.rows;

        for (let order of orders) {
            const itemsResult = await pool.query(`
                SELECT p.name, oi.quantity, oi.price, p.category
                FROM order_items oi
                JOIN products p ON oi.product_id = p.id
                WHERE oi.order_id = $1
            `, [order.id]);
            order.items = itemsResult.rows;
        }

        res.json({ success: true, data: orders });
    } catch (err) {
        console.error('Customer Pending Orders Error:', err);
        res.status(500).json({ success: false, error: 'Database error' });
    }
});

// 7. API សម្រាប់ Sales ចុច Accept
app.post('/api/orders/:id/accept', async (req, res) => {
    const { id } = req.params;
    try {
        const result = await pool.query(
            `UPDATE orders SET status = 'Pending' WHERE id = $1 AND status = 'Customer_Pending' RETURNING *`,
            [id]
        );
        if (result.rowCount === 0) {
            return res.status(400).json({ success: false, error: 'រកមិនឃើញ Order នេះ ឬត្រូវបានទទួលរួចហើយ!' });
        }
        res.json({ success: true, message: 'បានទទួលយក Order នេះដោយជោគជ័យ!' });
    } catch (err) {
        console.error('Accept Order Error:', err);
        res.status(500).json({ success: false, error: 'Database error' });
    }
});

// 💰 8. API សម្រាប់បង់ប្រាក់ Checkout តាម Order ID ធម្មតា
app.post('/api/orders/:id/pay', async (req, res) => {
    const { id } = req.params;
    const { payment_method, total_amount } = req.body;
    try {
        await pool.query(
            `UPDATE orders SET payment_method = $1, total_amount = $2, status = 'Completed' WHERE id = $3`,
            [payment_method || 'Cash', parseFloat(total_amount) || 0, id]
        );
        res.json({ success: true, message: 'បានបង់ប្រាក់ និងបញ្ចប់វិក្កយបត្រជោគជ័យ!' });
    } catch (err) {
        console.error('Pay Order Error:', err);
        res.status(500).json({ success: false, error: 'Database error' });
    }
});

// ✏️ 9. API សម្រាប់កែប្រែមុខទំនិញ (PUT Edit Order Items & Update Stock)
app.put('/api/orders/:id/items', async (req, res) => {
    const { id } = req.params;
    const { items, total_amount } = req.body;
    const client = await pool.connect();

    try {
        await client.query('BEGIN');

        const oldItemsRes = await client.query('SELECT product_id, quantity FROM order_items WHERE order_id = $1', [id]);
        for (let oldItem of oldItemsRes.rows) {
            if (oldItem.product_id) {
                await client.query('UPDATE products SET stock_qty = stock_qty + $1 WHERE id = $2', [oldItem.quantity, oldItem.product_id]);
            }
        }

        await client.query('DELETE FROM order_items WHERE order_id = $1', [id]);

        if (items && items.length > 0) {
            for (let newItem of items) {
                const checkStock = await client.query('SELECT stock_qty, name FROM products WHERE id = $1', [newItem.id]);
                if (checkStock.rows.length === 0) {
                    throw new Error(`ទំនិញ ID ${newItem.id} មិនមានក្នុងប្រព័ន្ធទេ។`);
                }
                const currentStock = checkStock.rows[0].stock_qty || 0;
                if (currentStock < newItem.quantity) {
                    throw new Error(`ទំនិញ "${checkStock.rows[0].name}" ក្នុងស្តុកសល់តែ ${currentStock} ប៉ុណ្ណោះ!`);
                }

                await client.query(
                    'INSERT INTO order_items (order_id, product_id, quantity, price) VALUES ($1, $2, $3, $4)',
                    [id, newItem.id, newItem.quantity, newItem.price]
                );
                await client.query('UPDATE products SET stock_qty = stock_qty - $1 WHERE id = $2', [newItem.quantity, newItem.id]);
            }
        }

        await client.query('UPDATE orders SET total_amount = $1 WHERE id = $2', [total_amount, id]);

        await client.query('COMMIT');
        res.json({ success: true, message: 'បានកែប្រែវិក្កយបត្រជោគជ័យ!' });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Update Order Items Error:', err);
        res.status(400).json({ success: false, error: err.message });
    } finally {
        client.release();
    }
});

// 🍳 API សម្រាប់ផ្ទះបាយ (គាំទ្រទាំង Category ថ្មីដែលធីកជា Kitchen និង Category ចាស់ៗ)
app.get('/api/orders/kitchen', async (req, res) => {
    try {
        const orderQuery = `
            SELECT DISTINCT o.id, o.table_no, o.total_amount, o.payment_method, o.status, o.created_at, u.full_name as cashier_name
            FROM orders o
            LEFT JOIN users u ON o.cashier_id = u.id
            WHERE o.status != 'Customer_Pending'
              AND (o.status IN ('Pending', 'Preparing') OR o.status IS NULL)
              AND EXISTS (
                  SELECT 1 FROM order_items oi
                  JOIN products p ON oi.product_id = p.id
                  LEFT JOIN categories c ON LOWER(TRIM(p.category)) = LOWER(TRIM(c.name))
                  WHERE oi.order_id = o.id 
                    AND (
                        c.is_kitchen = TRUE OR
                        LOWER(p.category) = 'food' OR
                        p.category LIKE '%គ្រឿងសមុទ្រ%' OR
                        p.category LIKE '%បាយឆា%' OR
                        p.category LIKE '%ស៊ុប%' OR
                        p.category LIKE '%សាច់គោ%' OR
                        p.category LIKE '%ឆាបន្លែ%' OR
                        p.category LIKE '%ភ្លា%' OR
                        p.category LIKE '%ម្ហូបចិន%'
                    )
              )
            ORDER BY o.id ASC
        `;
        const orderResult = await pool.query(orderQuery);
        const orders = orderResult.rows;

        for (let order of orders) {
            const itemsResult = await pool.query(`
                SELECT 
                    p.id as product_id,
                    p.name, 
                    oi.quantity,
                    p.category,
                    oi.id as item_id
                FROM order_items oi
                JOIN products p ON oi.product_id = p.id
                LEFT JOIN categories c ON LOWER(TRIM(p.category)) = LOWER(TRIM(c.name))
                WHERE oi.order_id = $1 
                  AND (
                      c.is_kitchen = TRUE OR
                      LOWER(p.category) = 'food' OR
                      p.category LIKE '%គ្រឿងសមុទ្រ%' OR
                      p.category LIKE '%បាយឆា%' OR
                      p.category LIKE '%ស៊ុប%' OR
                      p.category LIKE '%សាច់គោ%' OR
                      p.category LIKE '%ឆាបន្លែ%' OR
                      p.category LIKE '%ភ្លា%' OR
                      p.category LIKE '%ម្ហូបចិន%'
                  )
                ORDER BY oi.id ASC
            `, [order.id]);

            order.items = itemsResult.rows.map(item => ({
                name: item.name,
                quantity: item.quantity,
                added_qty: 0
            }));
        }

        res.json({ success: true, data: orders });
    } catch (err) {
        console.error('Kitchen Orders Error:', err);
        res.status(500).json({ success: false, error: 'Database error' });
    }
});

app.patch('/api/orders/:id/status', async (req, res) => {
    const { id } = req.params;
    const { status } = req.body;
    try {
        await pool.query('UPDATE orders SET status = $1 WHERE id = $2', [status, id]);
        res.json({ success: true, message: 'Updated order status successfully' });
    } catch (err) {
        res.status(500).json({ success: false, error: 'Database error' });
    }
});

// ================= REPORT & CASHIER APIs =================

app.get('/api/users/cashiers-list', async (req, res) => {
    try {
        const result = await pool.query("SELECT id, username, full_name FROM users WHERE role = 'Cashier' AND is_active = true ORDER BY id DESC");
        res.json({ success: true, data: result.rows });
    } catch (err) {
        console.error('Get Cashiers List Error:', err);
        res.status(500).json({ success: false, error: 'Database error: ' + err.message });
    }
});

app.get('/api/orders/history', async (req, res) => {
    const { fromDate, toDate } = req.query;
    try {
        let whereClauses = [];
        let params = [];

        if (fromDate) {
            params.push(`${fromDate} 00:00:00`);
            whereClauses.push(`o.created_at >= $${params.length}`);
        }
        if (toDate) {
            params.push(`${toDate} 23:59:59`);
            whereClauses.push(`o.created_at <= $${params.length}`);
        }

        const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

        const query = `
            SELECT o.id, o.table_no, o.total_amount, o.payment_method, o.status, o.created_at, u.full_name as cashier_name 
            FROM orders o
            LEFT JOIN users u ON o.cashier_id = u.id
            ${whereSql}
            ORDER BY o.id DESC
        `;
        const result = await pool.query(query, params);

        const profitQuery = `
            SELECT COALESCE(SUM((oi.price - COALESCE(s.cost_price, 0)) * oi.quantity), 0) as total_profit
            FROM order_items oi
            JOIN orders o ON oi.order_id = o.id
            LEFT JOIN (
                SELECT DISTINCT ON (product_id) product_id, cost_price 
                FROM stock_in_history 
                ORDER BY product_id, created_at DESC
            ) s ON oi.product_id = s.product_id
            ${whereSql}
        `;
        const profitResult = await pool.query(profitQuery, params);
        const totalProfit = parseFloat(profitResult.rows[0]?.total_profit || 0);

        const dailyQuery = `
            SELECT 
                DATE(o.created_at) as sale_date,
                COUNT(o.id) as total_orders,
                SUM(o.total_amount) as daily_revenue,
                COALESCE(SUM((oi.price - COALESCE(s.cost_price, 0)) * oi.quantity), 0) as daily_profit
            FROM orders o
            JOIN order_items oi ON o.id = oi.order_id
            LEFT JOIN (
                SELECT DISTINCT ON (product_id) product_id, cost_price 
                FROM stock_in_history 
                ORDER BY product_id, created_at DESC
            ) s ON oi.product_id = s.product_id
            ${whereSql}
            GROUP BY DATE(o.created_at)
            ORDER BY sale_date DESC;
        `;
        const dailyResult = await pool.query(dailyQuery, params);

        res.json({ 
            success: true, 
            data: result.rows,
            total_profit: totalProfit,
            daily_summary: dailyResult.rows
        });
    } catch (err) {
        console.error('Get Orders History Error:', err);
        res.status(500).json({ success: false, error: 'Database error: ' + err.message });
    }
});

app.get('/api/orders/cashier-activity/:cashierId', async (req, res) => {
    const { cashierId } = req.params;
    try {
        let query = `
            SELECT o.id, o.table_no, o.total_amount, o.payment_method, o.status, o.created_at, u.full_name as cashier_name 
            FROM orders o
            LEFT JOIN users u ON o.cashier_id = u.id
        `;
        let queryParams = [];

        if (cashierId && cashierId !== 'all') {
            query += ` WHERE o.cashier_id = $1`;
            queryParams.push(cashierId);
        }

        query += ` ORDER BY o.id DESC`;

        const result = await pool.query(query, queryParams);
        const orders = result.rows;
        
        let grandTotal = 0;
        orders.forEach(o => grandTotal += Number(o.total_amount || 0));

        res.json({
            success: true,
            total_bills: orders.length,
            grand_total: grandTotal,
            orders: orders,
            data: orders
        });
    } catch (err) {
        console.error('Get Cashier Activity Error:', err);
        res.status(500).json({ success: false, error: 'Database error: ' + err.message });
    }
});

app.get('/api/reports/category-summary', async (req, res) => {
    const { fromDate, toDate } = req.query;
    try {
        let whereClauses = [];
        let params = [];

        if (fromDate) {
            params.push(`${fromDate} 00:00:00`);
            whereClauses.push(`o.created_at >= $${params.length}`);
        }
        if (toDate) {
            params.push(`${toDate} 23:59:59`);
            whereClauses.push(`o.created_at <= $${params.length}`);
        }

        const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

        const query = `
            SELECT 
                COALESCE(p.category, 'General') as category_name,
                p.name as product_name,
                SUM(oi.quantity) as total_quantity,
                SUM(oi.quantity * oi.price) as total_sales
            FROM order_items oi
            JOIN orders o ON oi.order_id = o.id
            JOIN products p ON oi.product_id = p.id
            ${whereSql}
            GROUP BY p.category, p.name
            ORDER BY category_name ASC, total_quantity DESC;
        `;

        const result = await pool.query(query, params);
        res.json({ success: true, data: result.rows });
    } catch (err) {
        console.error('Category Summary Report Error:', err);
        res.status(500).json({ success: false, error: 'Database error: ' + err.message });
    }
});

// Root Route
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'login.html'));
});

app.listen(PORT, () => {
    console.log(`🚀 Server is running on port ${PORT}`);
});
