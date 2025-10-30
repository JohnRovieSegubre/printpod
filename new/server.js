// --- 1. SET UP DEPENDENCIES ---
// Load environment variables
require('dotenv').config();
// Import Express to run the server
const express = require('express');
// Import path for working with file paths
const path = require('path');
// Import fs (File System) for reading and writing files
const fs = require('fs');
// Import multer for handling file uploads
const multer = require('multer');
// Import the pdf-lib library to read PDF files
const { PDFDocument } = require('pdf-lib');
// Import the pdf-to-printer library
const { print } = require('pdf-to-printer');
// Import and initialize the stripe library with your secret key
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY || 'sk_test_...YOUR_STRIPE_SECRET_KEY');

// Add multer memory storage and upload at module scope so `upload` is available to routes
const storage = multer.memoryStorage();
const upload = multer({ storage });

// --- 2. INITIALIZE THE APP ---
// Create an Express application
const app = express();
// Define the port the server will run on
const PORT = 3000;

// --- 3. CONFIGURE MIDDLEWARE ---
// Serve static files (like HTML, CSS) from the 'public' directory
app.use(express.static(path.join(__dirname, 'public')));
// Parse JSON bodies for API requests
app.use(express.json());

// --- NEW: point server to the file-upload-app project folder so UI and data live together ---
const projectRoot = path.join(__dirname, 'file-upload-app'); // <- new root
// Serve static files from file-upload-app/public
app.use(express.static(path.join(projectRoot, 'public')));

// --- NEW: ensure dotenv loads .env from the file-upload-app project folder if present ---
const dotenv = require('dotenv');
const envPath = path.join(projectRoot, '.env');
if (fs.existsSync(envPath)) {
  dotenv.config({ path: envPath });
} else {
  // fallback to default .env in current folder (if any)
  dotenv.config();
}

// --- CREATE NECESSARY DIRECTORIES ---
// Store uploads and mapping inside the file-upload-app folder
const uploadsDir = path.join(projectRoot, 'secure_prints');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir);
}

const PRINT_CODES_FILE = path.join(projectRoot, 'print_codes.json');

// Helper to read/write mapping file safely (uses PRINT_CODES_FILE)
function readCodes() {
  try {
    if (fs.existsSync(PRINT_CODES_FILE)) {
      return JSON.parse(fs.readFileSync(PRINT_CODES_FILE, 'utf8') || '{}');
    }
  } catch (e) {
    console.error('Failed to read print codes file:', e);
  }
  return {};
}
function writeCodes(codes) {
  fs.writeFileSync(PRINT_CODES_FILE, JSON.stringify(codes, null, 2), 'utf8');
}

// --- 5. DEFINE SERVER ROUTES ---

// Endpoint for a user to upload a file and create a PaymentIntent
app.post('/upload', upload.single('file'), async (req, res) => {
    if (!req.file) {
        return res.status(400).send('No file uploaded.');
    }

    try {
        const pdfDoc = await PDFDocument.load(req.file.buffer);
        const numPages = pdfDoc.getPageCount();
        const pricePerPage = 25; // cents
        let price = numPages * pricePerPage;

        // Enforce Stripe minimum (example)
        const minAmount = 50;
        const amount = Math.max(price, minAmount);

        const printCode = Math.floor(100000 + Math.random() * 900000).toString();
        const uniqueFilename = `${Date.now()}-${printCode}.pdf`;
        const filePath = path.join(uploadsDir, uniqueFilename);

        fs.writeFileSync(filePath, req.file.buffer);

        const paymentIntent = await stripe.paymentIntents.create({
            amount: amount,
            currency: 'cad',
            automatic_payment_methods: { enabled: true },
            metadata: { printCode: printCode, filename: uniqueFilename, pages: numPages },
        });

        const codes = readCodes();
        codes[printCode] = {
            filename: uniqueFilename,
            price: amount,
            paymentIntentId: paymentIntent.id,
            pages: numPages
        };
        writeCodes(codes);

        // Return the code and price — kiosk will request clientSecret
        res.json({ printCode, price: amount });
    } catch (error) {
        console.error('Error processing upload:', error);
        res.status(500).json({ error: 'Failed to process file. Is it a valid PDF?' });
    }
});

// Endpoint for the Kiosk to get payment details (client secret, price, filename)
// Accepts either { printCode } or { code } to be tolerant with different frontends.
app.post('/get-payment-details', async (req, res) => {
    const inputCode = (req.body && (req.body.printCode || req.body.code || req.body.printcode)) || null;
    if (!inputCode) return res.status(400).json({ error: 'Missing printCode' });

    const codes = readCodes();
    const fileData = codes[String(inputCode)];
    if (!fileData) return res.status(404).json({ error: 'Invalid Print Code. It may have expired or already been printed.' });

    try {
        const paymentIntent = await stripe.paymentIntents.retrieve(fileData.paymentIntentId);
        res.json({
            clientSecret: paymentIntent.client_secret,
            price: fileData.price,
            filename: fileData.filename,
        });
    } catch (error) {
        console.error('Error retrieving payment intent:', error);
        res.status(500).json({ error: 'Could not retrieve payment details.' });
    }
});

// Endpoint to trigger the actual print job — verifies payment before printing
app.post('/print', async (req, res) => {
    // Accept either { printCode } or { code }
    const inputCode = (req.body && (req.body.printCode || req.body.code || req.body.printcode)) || null;
    if (!inputCode) return res.status(400).json({ error: 'Missing code' });

    const codes = readCodes();
    const fileData = codes[String(inputCode)];
    if (!fileData) return res.status(404).json({ error: 'Invalid Code. Already printed or expired.' });

    const filePath = path.join(uploadsDir, fileData.filename);
    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ error: 'File not found. It may have been removed.' });
    }

    try {
        // Verify the payment succeeded
        const paymentIntent = await stripe.paymentIntents.retrieve(fileData.paymentIntentId);
        if (paymentIntent.status !== 'succeeded') {
            return res.status(400).json({ error: 'Payment not successful. Please retry payment.' });
        }

        // Send to printer
        console.log(`Printing document: ${filePath}`);
        await print(filePath);
        console.log('Print completed');

        // Delete file and remove code mapping
        try { fs.unlinkSync(filePath); } catch (e) { console.warn('Failed to delete file after print:', e); }
        delete codes[String(inputCode)];
        writeCodes(codes);

        res.json({ success: true, message: 'Print job sent successfully!' });
    } catch (error) {
        console.error('Printing error:', error);
        res.status(500).json({ error: 'Failed to send the print job. Check server logs.' });
    }
});

// Add endpoint to expose publishable key to frontends so they always use the same account
app.get('/publishable-key', (req, res) => {
  res.json({ publishableKey: process.env.STRIPE_PUBLISHABLE_KEY || null });
});

// Optional: quick endpoint to check publishable key (if you want frontends to fetch it)
app.get('/publishable-key', (req, res) => {
  res.json({ publishableKey: process.env.STRIPE_PUBLISHABLE_KEY || null });
});

// Updated CSP middleware: allow Stripe, local connections, Google Fonts (styles + fonts), and Tailwind CDN for dev.
// Tighten for production as needed.
app.use((req, res, next) => {
	const csp = [
		"default-src 'self' http: https:;",
		// allow Tailwind CDN and Stripe JS
		"script-src 'self' https://js.stripe.com https://cdn.tailwindcss.com https://cdn.jsdelivr.net 'unsafe-inline';",
		"connect-src 'self' https://api.stripe.com http://localhost:3000 ws: wss: https://fonts.googleapis.com;",
		"img-src 'self' data:;",
		// allow Google Fonts stylesheet and inline styles (dev) and jsdelivr-hosted CSS
		"style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdn.jsdelivr.net;",
		"style-src-elem 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdn.jsdelivr.net;",
		// allow font files from fonts.gstatic.com
		"font-src 'self' https://fonts.gstatic.com data:;",
		"frame-src https://js.stripe.com;"
	].join(' ');
	res.setHeader('Content-Security-Policy', csp);
	next();
});

// --- 6. START THE SERVER ---
// Start the server and listen for connections on the specified port
app.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
});
