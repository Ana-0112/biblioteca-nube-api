require("dotenv").config();
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const express = require("express");
const cors = require("cors");
const mongoose = require("mongoose");
const multer = require("multer");
const nodemailer = require("nodemailer");
const { v2: cloudinary } = require("cloudinary");

const app = express();
app.use(cors());
app.use(express.json({ limit: "1mb" }));

// ==========================================
// 1. CONFIGURACIÓN DE CORREO (GMAIL / RESEND)
// ==========================================
const gmailUser = (process.env.GMAIL_USER || "").trim();
const gmailAppPassword = (process.env.GMAIL_APP_PASSWORD || "").replace(/\s+/g, "");
const resendApiKey = (process.env.RESEND_API_KEY || "").trim();
const fromEmail = (
  process.env.RESEND_FROM || "Biblioteca Digital <onboarding@resend.dev>"
).trim();

const mailTransporter =
  gmailUser && gmailAppPassword
    ? nodemailer.createTransport({
        service: "gmail",
        auth: {
          user: gmailUser,
          pass: gmailAppPassword
        }
      })
    : null;

const codigosPendientes = new Map();
const EXPIRACION_MS = 10 * 60 * 1000; // 10 minutos
const MAX_INTENTOS = 5;

function generarCodigo6Digitos() {
  return String(crypto.randomInt(100000, 1000000));
}

function esCorreoValido(correo) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(correo);
}

setInterval(() => {
  const ahora = Date.now();
  for (const [correo, registro] of codigosPendientes.entries()) {
    if (ahora > registro.expiraEn) {
      codigosPendientes.delete(correo);
    }
  }
}, 60 * 1000).unref();

// ==========================================
// 2. CONFIGURACIÓN DE CLOUDINARY Y MULTER
// ==========================================
cloudinary.config({
  cloud_name: (process.env.CLOUDINARY_CLOUD_NAME || "").trim(),
  api_key: (process.env.CLOUDINARY_API_KEY || "").trim(),
  api_secret: (process.env.CLOUDINARY_API_SECRET || "").trim()
});

const uploadDir = path.join(os.tmpdir(), "biblioteca_uploads");
fs.mkdirSync(uploadDir, { recursive: true });

const MAX_FILE_SIZE_BYTES = 100 * 1024 * 1024;

const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, uploadDir),
    filename: (req, file, cb) => {
      const safeOriginal = (file.originalname || "archivo.pdf").replace(/[^a-zA-Z0-9._-]/g, "_");
      cb(null, `${Date.now()}_${safeOriginal}`);
    }
  }),
  limits: { fileSize: MAX_FILE_SIZE_BYTES }
});

// ==========================================
// 3. MODELO DE MONGOOSE (LIBROS)
// ==========================================
const libroSchema = new mongoose.Schema(
  {
    app: { type: String, default: "general", trim: true }, // "general" o "kids"
    titulo: { type: String, required: true, trim: true },
    autor: { type: String, default: "Archivo en la nube", trim: true },
    categoria: { type: String, default: "General", trim: true },
    saga: { type: String, default: null, trim: true },
    tamano: { type: String, default: "PDF" },
    paginas: { type: Number, default: 1 },
    portadaColorArgb: { type: Number, default: -4696968 },
    pdfUrl: { type: String, required: true },
    cloudinaryPublicId: { type: String, required: true }
  },
  { timestamps: true }
);

const Libro = mongoose.model("Libro", libroSchema);

function subirPdfGrandeACloudinary(filePath, nombreBase, appOrigen = "general") {
  const carpetaApp = appOrigen === "kids" ? "biblioteca_kids/pdfs" : "biblioteca_digital/pdfs";
  const publicId = `${Date.now()}_${nombreBase.replace(/[^a-zA-Z0-9_-]/g, "_")}.pdf`;
  return new Promise((resolve, reject) => {
    cloudinary.uploader.upload_large(
      filePath,
      {
        folder: carpetaApp,
        resource_type: "raw",
        public_id: publicId,
        chunk_size: 6 * 1024 * 1024
      },
      (error, result) => {
        if (error) return reject(error);
        resolve(result);
      }
    );
  });
}

function eliminarArchivoTemporal(filePath) {
  if (!filePath) return;
  fs.unlink(filePath, () => {});
}

// ==========================================
// 4. RUTAS GENERALES Y DE VERIFICACIÓN
// ==========================================
app.get("/", (req, res) => {
  res.status(200).json({
    ok: true,
    servicio: "Biblioteca Digital API (Verificación + Cloudinary)",
    timestamp: new Date().toISOString()
  });
});

app.post("/enviar-codigo", async (req, res) => {
  const correo = (req.body?.correo || "").trim().toLowerCase();

  if (!correo || !esCorreoValido(correo)) {
    return res.status(400).json({
      ok: false,
      error: "Correo electrónico no válido"
    });
  }

  if (!mailTransporter && !resendApiKey) {
    console.error("Faltan credenciales de correo (GMAIL_USER/GMAIL_APP_PASSWORD o RESEND_API_KEY)");
    return res.status(500).json({
      ok: false,
      error: "Falta configurar el servicio de correo en el servidor"
    });
  }

  const codigo = generarCodigo6Digitos();
  codigosPendientes.set(correo, {
    codigo,
    expiraEn: Date.now() + EXPIRACION_MS,
    intentos: 0
  });

  const textoPlano = `Tu código de verificación es: ${codigo}. Expira en 10 minutos.`;
  const htmlCorreo = `
    <div style="font-family: Arial, sans-serif; padding: 16px; max-width: 420px;">
      <h2 style="margin-top: 0;">Biblioteca Digital</h2>
      <p>Usa el siguiente código para verificar tu correo electrónico:</p>
      <p style="font-size: 26px; font-weight: bold; letter-spacing: 5px; color: #C2597C; margin: 16px 0;">
        ${codigo}
      </p>
      <p style="font-size: 12px; color: #666;">
        Este código vence en 10 minutos. Si no lo solicitaste, ignora este mensaje.
      </p>
    </div>
  `;

  try {
    console.log("Intentando enviar código a:", correo);

    if (mailTransporter) {
      await mailTransporter.sendMail({
        from: `"Biblioteca Digital" <${gmailUser}>`,
        to: correo,
        subject: "Código de verificación - Biblioteca Digital",
        text: textoPlano,
        html: htmlCorreo
      });
      console.log("Código enviado por Gmail a:", correo);
      return res.status(200).json({ ok: true, mensaje: "Código enviado" });
    }

    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${resendApiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        from: fromEmail,
        to: [correo],
        subject: "Código de verificación - Biblioteca Digital",
        text: textoPlano,
        html: htmlCorreo
      })
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      codigosPendientes.delete(correo);
      console.error("Error de Resend:", response.status, data);
      return res.status(502).json({
        ok: false,
        error: data?.message || "No se pudo enviar el correo"
      });
    }

    console.log("Código enviado por Resend a:", correo, "ID:", data.id);
    return res.status(200).json({ ok: true, mensaje: "Código enviado" });
  } catch (error) {
    codigosPendientes.delete(correo);
    console.error("Error enviando correo:", error);
    return res.status(500).json({ ok: false, error: "No se pudo enviar el correo" });
  }
});

app.post("/verificar-codigo", (req, res) => {
  const correo = (req.body?.correo || "").trim().toLowerCase();
  const codigoIngresado = String(req.body?.codigo || "").trim();

  if (!correo || !esCorreoValido(correo) || !/^\d{6}$/.test(codigoIngresado)) {
    return res.status(400).json({
      ok: false,
      error: "Correo o código de 6 dígitos no válido"
    });
  }

  const registro = codigosPendientes.get(correo);
  if (!registro) {
    return res.status(400).json({
      ok: false,
      error: "No hay un código activo para este correo"
    });
  }

  if (Date.now() > registro.expiraEn) {
    codigosPendientes.delete(correo);
    return res.status(400).json({
      ok: false,
      error: "El código ha expirado, solicita uno nuevo"
    });
  }

  if (registro.intentos >= MAX_INTENTOS) {
    codigosPendientes.delete(correo);
    return res.status(429).json({
      ok: false,
      error: "Demasiados intentos, solicita un nuevo código"
    });
  }

  if (registro.codigo !== codigoIngresado) {
    registro.intentos += 1;
    return res.status(400).json({
      ok: false,
      error: "Código incorrecto"
    });
  }

  codigosPendientes.delete(correo);
  return res.status(200).json({
    ok: true,
    verificado: true,
    mensaje: "Correo verificado"
  });
});

// ==========================================
// 5. RUTAS DE LIBROS (CLOUDINARY + MONGODB)
// ==========================================
app.get("/libros", async (req, res) => {
  try {
    const filtro = {};
    if (req.query.app && String(req.query.app).trim() !== "") {
      filtro.app = String(req.query.app).trim().toLowerCase();
    }
    const libros = await Libro.find(filtro).sort({ createdAt: -1 });
    return res.status(200).json({ ok: true, libros });
  } catch (error) {
    console.error("Error obteniendo libros:", error);
    return res.status(500).json({ ok: false, error: "Error al obtener libros" });
  }
});

app.post(
  "/libros",
  (req, res, next) => {
    upload.single("pdf")(req, res, (err) => {
      if (err instanceof multer.MulterError) {
        if (err.code === "LIMIT_FILE_SIZE") {
          return res.status(413).json({
            ok: false,
            error: `El archivo excede el límite máximo permitido (${Math.round(MAX_FILE_SIZE_BYTES / (1024 * 1024))} MB)`
          });
        }
        return res.status(400).json({ ok: false, error: err.message });
      }
      if (err) {
        return res.status(500).json({ ok: false, error: "Error al recibir el archivo" });
      }
      next();
    });
  },
  async (req, res) => {
    const rutaTemporal = req.file ? req.file.path : null;
    try {
      if (!req.file) {
        return res.status(400).json({ ok: false, error: "Debes adjuntar un archivo PDF en el campo 'pdf'" });
      }

      const appOrigen =
        req.body.app && String(req.body.app).trim() !== ""
          ? String(req.body.app).trim().toLowerCase()
          : "general";
      const tituloLimpio = (req.body.titulo || req.file.originalname || "Libro PDF")
        .replace(/\.pdf$/i, "")
        .trim();
      const autorLimpio = (req.body.autor || "Archivo en la nube").trim();
      const categoriaLimpia = (req.body.categoria || "General").trim();
      const sagaLimpia = req.body.saga && req.body.saga.trim() !== "" ? req.body.saga.trim() : null;
      const paginasNum = Number(req.body.paginas) > 0 ? Number(req.body.paginas) : 1;
      const colorArgb = req.body.portadaColorArgb ? Number(req.body.portadaColorArgb) : -4696968;

      const resultadoCloud = await subirPdfGrandeACloudinary(rutaTemporal, tituloLimpio, appOrigen);

      const nuevoLibro = await Libro.create({
        app: appOrigen,
        titulo: tituloLimpio,
        autor: autorLimpio,
        categoria: categoriaLimpia,
        saga: sagaLimpia,
        tamano: "PDF",
        paginas: paginasNum,
        portadaColorArgb: colorArgb,
        pdfUrl: resultadoCloud.secure_url,
        cloudinaryPublicId: resultadoCloud.public_id
      });

      eliminarArchivoTemporal(rutaTemporal);
      return res.status(201).json({ ok: true, libro: nuevoLibro });
    } catch (error) {
      eliminarArchivoTemporal(rutaTemporal);
      console.error("Error subiendo libro:", error);
      return res.status(500).json({ ok: false, error: "No se pudo guardar el libro en la nube" });
    }
  }
);

app.delete("/libros/:id", async (req, res) => {
  try {
    const libro = await Libro.findById(req.params.id);
    if (!libro) {
      return res.status(404).json({ ok: false, error: "Libro no encontrado" });
    }

    if (libro.cloudinaryPublicId) {
      await cloudinary.uploader.destroy(libro.cloudinaryPublicId, { resource_type: "raw" });
    }

    await Libro.findByIdAndDelete(req.params.id);
    return res.status(200).json({ ok: true, mensaje: "Libro eliminado" });
  } catch (error) {
    console.error("Error eliminando libro:", error);
    return res.status(500).json({ ok: false, error: "No se pudo eliminar el libro" });
  }
});
app.post("/libros/registrar", async (req, res) => {
  try {
    const pdfUrl = (req.body?.pdfUrl || "").trim();
    const tituloLimpio = (req.body?.titulo || "Libro PDF")
      .replace(/\.pdf$/i, "")
      .trim();

    if (!pdfUrl) {
      return res.status(400).json({ ok: false, error: "Falta pdfUrl" });
    }

    const appOrigen =
      req.body?.app && String(req.body.app).trim() !== ""
        ? String(req.body.app).trim().toLowerCase()
        : "kids";

    const nuevoLibro = await Libro.create({
      app: appOrigen,
      titulo: tituloLimpio || "Libro PDF",
      autor: (req.body?.autor || "Archivo en la nube").trim(),
      categoria: (req.body?.categoria || "General").trim(),
      saga: req.body?.saga && String(req.body.saga).trim() !== ""
        ? String(req.body.saga).trim()
        : null,
      tamano: (req.body?.tamano || "PDF").trim(),
      paginas: Number(req.body?.paginas) > 0 ? Number(req.body.paginas) : 1,
      portadaColorArgb: req.body?.portadaColorArgb
        ? Number(req.body.portadaColorArgb)
        : -4696968,
      pdfUrl,
      cloudinaryPublicId: (req.body?.cloudinaryPublicId || `app_${Date.now()}`).trim()
    });

    return res.status(201).json({ ok: true, libro: nuevoLibro });
  } catch (error) {
    console.error("Error registrando libro:", error);
    return res.status(500).json({ ok: false, error: "No se pudo guardar el libro en la base de datos" });
  }
});

// ==========================================
// 6. ARRANQUE DEL SERVIDOR
// ==========================================
const PORT = process.env.PORT || 3000;

mongoose
  .connect(process.env.MONGODB_URI)
  .then(() => {
    console.log("Conectado a MongoDB Atlas");
    app.listen(PORT, () => {
      console.log(`Servidor corriendo en puerto ${PORT}`);
    });
  })
  .catch((error) => {
    console.error("Error conectando a MongoDB Atlas:", error);
  });