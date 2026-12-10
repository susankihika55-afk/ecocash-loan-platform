
require("dotenv").config();

const express = require("express");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const { Pool } = require("pg");
const crypto = require("crypto");
const path = require("path");

const app = express();

app.use(helmet());
app.use(express.json({ limit: "20kb" }));

app.use("/api/", rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 50
}));

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.NODE_ENV === "production"
    ? { rejectUnauthorized: false }
    : false
});

const PORT = process.env.PORT || 3000;

async function initializeDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS applications (
      id UUID PRIMARY KEY,
      reference_code VARCHAR(30) UNIQUE NOT NULL,
      loan_type VARCHAR(50) NOT NULL,
      loan_amount NUMERIC(12,2) NOT NULL,
      loan_term INTEGER NOT NULL,
      loan_purpose VARCHAR(200) NOT NULL,
      first_name VARCHAR(100) NOT NULL,
      last_name VARCHAR(100) NOT NULL,
      email VARCHAR(200) NOT NULL,
      phone VARCHAR(30) NOT NULL,
      country VARCHAR(80) NOT NULL,
      employment_status VARCHAR(80) NOT NULL,
      annual_income NUMERIC(12,2) NOT NULL,
      status VARCHAR(30) DEFAULT 'pending',
      approved_amount NUMERIC(12,2),
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
}

async function telegram(message) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;

  if (!token || !chatId) return;

  try {
    await fetch(
      `https://api.telegram.org/bot${token}/sendMessage`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          chat_id: chatId,
          text: message
        })
      }
    );
  } catch (error) {
    console.error("Telegram notification failed");
  }
}

// Submit a new loan application
app.post("/api/applications", async (req, res) => {
  try {
    const {
      loanType,
      loanAmount,
      loanTerm,
      loanPurpose,
      firstName,
      lastName,
      email,
      phone,
      country,
      employmentStatus,
      annualIncome
    } = req.body;

    const amount = Number(loanAmount);
    const term = Number(loanTerm);
    const income = Number(annualIncome);

    if (
      !loanType || !loanPurpose ||
      !firstName || !lastName ||
      !email || !phone || !country ||
      !employmentStatus
    ) {
      return res.status(400).json({
        error: "Please complete all required fields."
      });
    }

    if (
      !Number.isFinite(amount) ||
      amount < 100 || amount > 5000 ||
      ![6, 12, 24, 36, 48, 60].includes(term) ||
      !Number.isFinite(income) ||
      income < 0 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
      !/^\+?[0-9]{7,15}$/.test(phone)
    ) {
      return res.status(400).json({
        error: "Please check your application details."
      });
    }

    const id = crypto.randomUUID();

    const referenceCode =
      "APP-" + crypto.randomBytes(8).toString("hex").toUpperCase();

    await pool.query(
      `INSERT INTO applications (
        id, reference_code, loan_type, loan_amount,
        loan_term, loan_purpose, first_name,
        last_name, email, phone, country,
        employment_status, annual_income
      ) VALUES (
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13
      )`,
      [
        id, referenceCode, loanType, amount,
        term, loanPurpose, firstName,
        lastName, email, phone, country,
        employmentStatus, income
      ]
    );

    await telegram(
      "NEW LOAN APPLICATION\n" +
      "Reference: " + referenceCode +
      "\nAmount: $" + amount +
      "\nStatus: Pending review"
    );

    res.status(201).json({
      message: "Application received.",
      trackingId: id,
      referenceCode,
      status: "pending"
    });

  } catch (error) {
    console.error(error);

    res.status(500).json({
      error: "Unable to submit application."
    });
  }
});

// Customer checks application status
app.get("/api/applications/:id/status", async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT status, approved_amount, reference_code
       FROM applications WHERE id = $1`,
      [req.params.id]
    );

    if (!result.rows.length) {
      return res.status(404).json({
        error: "Application not found."
      });
    }

    res.json({
      status: result.rows[0].status,
      approvedAmount: result.rows[0].approved_amount,
      referenceCode: result.rows[0].reference_code
    });

  } catch (error) {
    res.status(500).json({
      error: "Unable to check application."
    });
  }
});

// Administrator authentication
function adminAuth(req, res, next) {
  const secret = process.env.ADMIN_SECRET;

  if (
    !secret ||
    req.headers.authorization !== `Bearer ${secret}`
  ) {
    return res.status(401).json({
      error: "Administrator authentication required."
    });
  }

  next();
}

// Administrator views applications
app.get("/api/admin/applications", adminAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, reference_code, loan_amount,
       loan_term, status, created_at
       FROM applications
       ORDER BY created_at DESC`
    );

    res.json(result.rows);

  } catch (error) {
    res.status(500).json({
      error: "Unable to load applications."
    });
  }
});

// Administrator approves or rejects
app.post(
  "/api/admin/applications/:id/decision",
  adminAuth,
  async (req, res) => {
    try {
      const { decision, approvedAmount } = req.body;

      if (!["approved", "rejected"].includes(decision)) {
        return res.status(400).json({
          error: "Invalid decision."
        });
      }

      let amount = null;

      if (decision === "approved") {
        amount = Number(approvedAmount);

        if (!Number.isFinite(amount) || amount <= 0) {
          return res.status(400).json({
            error: "Enter a valid approved amount."
          });
        }
      }

      const result = await pool.query(
        `UPDATE applications
         SET status = $1, approved_amount = $2
         WHERE id = $3
         RETURNING id, reference_code, status`,
        [decision, amount, req.params.id]
      );

      if (!result.rows.length) {
        return res.status(404).json({
          error: "Application not found."
        });
      }

      await telegram(
        "APPLICATION DECISION\n" +
        "Reference: " + result.rows[0].reference_code +
        "\nDecision: " + decision
      );

      res.json({
        message: "Application updated.",
        status: decision
      });

    } catch (error) {
      res.status(500).json({
        error: "Unable to update application."
      });
    }
  }
);

// Serve CSS stylesheet
app.get("/style.css", (req, res) => {
  res.sendFile(path.join(__dirname, "style.css"));
});

// Serve website pages
const pages = [
  "index.html",
  "application.html",
  "confirmation.html",
  "tracking.html",
  "review.html",
  "reference.html",
  "congratulations.html"
];

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

pages.slice(1).forEach(page => {
  app.get("/" + page, (req, res) => {
    res.sendFile(path.join(__dirname, page));
  });
});

initializeDatabase()
  .then(() => {
    app.listen(PORT, () => {
      console.log("Loan platform server running on port " + PORT);
    });
  })
  .catch(error => {
    console.error("Database initialization failed:", error);
    process.exit(1);
  });
