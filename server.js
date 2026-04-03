// server.js
import express from "express";
import cors from "cors";
import WebSocket from "ws";
import enigma from "enigma.js";
import schema from "enigma.js/schemas/12.170.2.json" assert { type: "json" };

const app = express();
app.use(cors());
app.use(express.json());

const {
  QLIK_TENANT,        // e.g. yourtenant.eu.qlikcloud.com
  QLIK_CLIENT_ID,
  QLIK_CLIENT_SECRET,
  QLIK_APP_ID,
  PORT = 8080,
} = process.env;

if (!QLIK_TENANT || !QLIK_CLIENT_ID || !QLIK_CLIENT_SECRET || !QLIK_APP_ID) {
  throw new Error("Missing one or more required env vars: QLIK_TENANT, QLIK_CLIENT_ID, QLIK_CLIENT_SECRET, QLIK_APP_ID");
}

async function getAccessToken() {
  const tokenUrl = `https://${QLIK_TENANT}/oauth/token`;

  const body = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: QLIK_CLIENT_ID,
    client_secret: QLIK_CLIENT_SECRET,
  });

  const res = await fetch(tokenUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "Accept": "application/json",
    },
    body: body.toString(),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Token request failed: ${res.status} ${text}`);
  }

  return await res.json();
}

async function openQlikSession(accessToken) {
  const url = `wss://${QLIK_TENANT}/app/${QLIK_APP_ID}`;

  const session = enigma.create({
    schema,
    url,
    createSocket: targetUrl =>
      new WebSocket(targetUrl, {
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      }),
  });

  const global = await session.open();
  const app = await global.openDoc(QLIK_APP_ID);
  return { session, app };
}

async function fetchAllRows(appHandle, pageHeight = 5000) {
  // Build the same logic you discovered manually:
  // Dimensions:
  //   Side, Fiscal Week, Material Group Level 2, Article ID & Desc, Weekday
  // Measure:
  //   Sum({$<[Comparison Type Code]={'TY'}>} Quantity)

  const obj = await appHandle.createSessionObject({
    qInfo: { qType: "sales-qty-export" },
    qHyperCubeDef: {
      qDimensions: [
        { qDef: { qFieldDefs: ["Side"] } },
        { qDef: { qFieldDefs: ["Fiscal Week"] } },
        { qDef: { qFieldDefs: ["Material Group Level 2"] } },
        { qDef: { qFieldDefs: ["Article ID & Desc"] } },
        { qDef: { qFieldDefs: ["Weekday"] } },
      ],
      qMeasures: [
        {
          qDef: {
            qDef: "Sum({$<[Comparison Type Code]={'TY'}>} Quantity)",
          },
        },
      ],
      qInitialDataFetch: [
        { qTop: 0, qLeft: 0, qHeight: pageHeight, qWidth: 6 },
      ],
    },
  });

  const layout = await obj.getLayout();
  const totalRows = layout.qHyperCube.qSize.qcy;
  const rows = [];

  for (let top = 0; top < totalRows; top += pageHeight) {
    const pages = await obj.getHyperCubeData("/qHyperCubeDef", [
      {
        qTop: top,
        qLeft: 0,
        qHeight: Math.min(pageHeight, totalRows - top),
        qWidth: 6,
      },
    ]);

    const matrix = pages?.[0]?.qMatrix || [];
    for (const row of matrix) {
      rows.push({
        side: row[0]?.qText || "",
        fiscalWeek: row[1]?.qText || "",
        materialGroupLevel2: row[2]?.qText || "",
        articleIdDesc: row[3]?.qText || "",
        weekday: row[4]?.qText || "",
        quantity: row[5]?.qNum ?? null, // use qNum, not qText
      });
    }
  }

  return rows;
}

function applyFilters(rows, filters = {}) {
  const {
    side,
    businessArea, // kept here for future use if you add Business Area as a dimension/filter in Qlik
    fiscalWeek,
    weekday,
    materialGroupLevel2,
  } = filters;

  return rows.filter(r => {
    if (side && r.side !== side) return false;
    if (fiscalWeek && r.fiscalWeek !== fiscalWeek) return false;
    if (weekday && r.weekday !== weekday) return false;
    if (materialGroupLevel2 && r.materialGroupLevel2 !== materialGroupLevel2) return false;
    return true;
  });
}

app.get("/health", (_req, res) => {
  res.json({ ok: true });
});

app.post("/qlik-sales-qty", async (req, res) => {
  let session;
  try {
    const {
      side,                // e.g. "Strensham North"
      fiscalWeek,          // optional
      weekday,             // optional
      materialGroupLevel2, // optional
    } = req.body || {};

    const token = await getAccessToken();
    const { session: qSession, app: qApp } = await openQlikSession(token.access_token);
    session = qSession;

    let rows = await fetchAllRows(qApp, 5000);

    // Filter in backend after fetch.
    // This keeps the Qlik expression simpler and avoids invalid-command issues.
    rows = applyFilters(rows, {
      side,
      fiscalWeek,
      weekday,
      materialGroupLevel2,
    });

    res.json({
      ok: true,
      rowCount: rows.length,
      rows,
    });
  } catch (err) {
    res.status(500).json({
      ok: false,
      error: err.message || String(err),
    });
  } finally {
    if (session) {
      try {
        await session.close();
      } catch {
        // ignore close errors
      }
    }
  }
});

app.listen(PORT, () => {
  console.log(`Server listening on ${PORT}`);
});
