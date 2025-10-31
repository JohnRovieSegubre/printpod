// Load environment (try project .env first)
const fs = require('fs');
const path = require('path');
const projectEnv = path.join(__dirname, 'file-upload-app', '.env');
if (fs.existsSync(projectEnv)) {
	try {
		require('dotenv').config({ path: projectEnv });
	} catch (e) {
		// ignore
	}
} else {
	try {
		require('dotenv').config();
	} catch (e) {}
}

// --- dependencies (CommonJS) ---
const express = require('express');
const multer = require('multer');
const { PDFDocument } = require('pdf-lib');
const { print } = require('pdf-to-printer');
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY || 'sk_test_replace_with_real_key');

// --- app setup ---
const app = express();
const PORT = 3000;

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json());

// storage and files under this server folder (adjust if you prefer file-upload-app root)
const uploadsDir = path.join(__dirname, 'secure_prints');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir);
const PRINT_CODES_FILE = path.join(__dirname, 'print_codes.json');

// pricing from env
const pricing = {
	bw: parseInt(process.env.PRICE_PER_PAGE_BW || '25', 10),
	color: parseInt(process.env.PRICE_PER_PAGE_COLOR || '50', 10),
	legalMultiplier: parseFloat(process.env.PRICE_MULTIPLIER_LEGAL || '1.25'),
	duplexDiscount: parseFloat(process.env.PRICE_DISCOUNT_DUPLEX || '0.95'),
};

// multer memory storage
const storage = multer.memoryStorage();
const upload = multer({ storage });

// helper read/write mapping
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

// GET /config -> publishable key + pricing for kiosk
app.get('/config', (req, res) => {
	res.json({
		publishableKey: process.env.STRIPE_PUBLISHABLE_KEY || null,
		pricing: {
			bw: pricing.bw,
			color: pricing.color,
			legalMultiplier: pricing.legalMultiplier,
			duplexDiscount: pricing.duplexDiscount,
		},
	});
});

// POST /upload -> store file, count pages, return printCode & numPages (no payment)
app.post('/upload', upload.single('file'), async (req, res) => {
	if (!req.file) return res.status(400).send('No file uploaded.');
	try {
		const pdfDoc = await PDFDocument.load(req.file.buffer);
		const numPages = pdfDoc.getPageCount();

		const printCode = Math.floor(100000 + Math.random() * 900000).toString();
		const uniqueFilename = `${Date.now()}-${printCode}.pdf`;
		const filePath = path.join(uploadsDir, uniqueFilename);
		fs.writeFileSync(filePath, req.file.buffer);

		const codes = readCodes();
		codes[printCode] = {
			filename: uniqueFilename,
			numPages,
		};
		writeCodes(codes);

		res.json({
			printCode,
			numPages,
			priceQuote: numPages * pricing.bw, // base quote in cents
		});
	} catch (err) {
		console.error('Error processing upload:', err);
		res.status(500).json({ error: 'Failed to process file. Is it a valid PDF?' });
	}
});

// POST /get-job-details -> kiosk fetches file metadata for code
app.post('/get-job-details', (req, res) => {
	const { printCode } = req.body || {};
	if (!printCode) return res.status(400).json({ error: 'Missing printCode' });
	const codes = readCodes();
	const job = codes[printCode];
	if (!job) return res.status(404).json({ error: 'Invalid Print Code.' });
	res.json({ filename: job.filename, numPages: job.numPages });
});

// POST /create-payment-intent -> create PaymentIntent on kiosk with options
app.post('/create-payment-intent', async (req, res) => {
	const { printCode, copies = 1, isColor = false, paperSize = 'letter', isDuplex = false } = req.body || {};
	if (!printCode) return res.status(400).json({ error: 'Missing printCode' });

	const codes = readCodes();
	const job = codes[printCode];
	if (!job) return res.status(404).json({ error: 'Invalid Print Code.' });

	// compute price
	let pagePrice = isColor ? pricing.color : pricing.bw;
	let pricePerCopy = job.numPages * pagePrice;
	if (paperSize === 'legal') pricePerCopy *= pricing.legalMultiplier;
	if (isDuplex) pricePerCopy *= pricing.duplexDiscount;
	const finalAmountInCents = Math.round(pricePerCopy * copies);

	try {
		const paymentIntent = await stripe.paymentIntents.create({
			amount: finalAmountInCents,
			currency: 'cad',
			automatic_payment_methods: { enabled: true },
			metadata: {
				printCode,
				copies: String(copies),
				isColor: String(isColor),
				paperSize,
				isDuplex: String(isDuplex),
			},
		});

		job.paymentIntentId = paymentIntent.id;
		writeCodes(codes);

		res.json({ clientSecret: paymentIntent.client_secret, finalAmount: finalAmountInCents });
	} catch (err) {
		console.error('Error creating PaymentIntent:', err);
		res.status(500).json({ error: 'Could not create payment intent.' });
	}
});

// POST /print -> verify payment succeeded, print and cleanup
app.post('/print', async (req, res) => {
	const { printCode } = req.body || {};
	if (!printCode) return res.status(400).json({ error: 'Missing printCode' });

	const codes = readCodes();
	const job = codes[printCode];
	if (!job || !job.paymentIntentId) return res.status(400).json({ error: 'Payment has not been initiated for this job.' });

	const filePath = path.join(uploadsDir, job.filename);
	if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'File not found.' });

	try {
		const paymentIntent = await stripe.paymentIntents.retrieve(job.paymentIntentId);
		if (paymentIntent.status !== 'succeeded') {
			return res.status(400).json({ error: 'Payment not successful.' });
		}

		const { copies = '1', isColor = 'false', paperSize = 'letter', isDuplex = 'false' } = paymentIntent.metadata || {};

		const printOptions = {
			copies: parseInt(copies, 10) || 1,
			paperSize: paperSize === 'legal' ? 'Legal' : 'Letter',
			duplex: isDuplex === 'true' ? 'DuplexNoTumble' : undefined,
			options: {
				color: isColor === 'true' ? 'color' : 'monochrome',
			},
		};

		console.log('Printing', filePath, printOptions);
		await print(filePath, printOptions);

		try { fs.unlinkSync(filePath); } catch (e) { console.warn('Could not delete file:', e); }
		delete codes[printCode];
		writeCodes(codes);

		res.json({ success: true });
	} catch (err) {
		console.error('Printing error:', err);
		res.status(500).json({ error: 'Failed to print.' });
	}
});

app.listen(PORT, () => {
	console.log(`Server running at http://localhost:${PORT}`);
});
