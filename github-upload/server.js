const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { URL } = require('node:url');
const { Pool } = require('pg');
const {
  hasPaidForAccess: hasPaid,
  getSubscriptionPeriodEnd,
  getPaddlePriceId,
  getCourseByPaddlePriceId,
  verifyPaddleSignature
} = require('./subscription-utils');

function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const separatorIndex = trimmed.indexOf('=');
    if (separatorIndex === -1) continue;
    const key = trimmed.slice(0, separatorIndex).trim();
    const value = trimmed.slice(separatorIndex + 1).trim();
    if (!key) continue;
    process.env[key] = value.replace(/^['"]|['"]$/g, '');
  }
}

loadEnvFile(path.join(__dirname, '.env'));

const root = __dirname;
const publicDir = path.join(root, 'public');
const uploadDir = path.join(publicDir, 'uploads');
const dataDir = path.join(root, 'data');
const courseContentDir = path.join(dataDir, 'course-content');
const bookingsFile = path.join(dataDir, 'bookings.json');
const contactsFile = path.join(dataDir, 'contacts.json');
const studentsFile = path.join(dataDir, 'students.json');
const pendingRegistrationsFile = path.join(dataDir, 'pending-registrations.json');
const coursesFile = path.join(dataDir, 'courses.json');
const databaseUrl = String(process.env.DATABASE_URL || '').trim();
const databasePool = databaseUrl ? new Pool({
  connectionString: databaseUrl,
  ssl: { ca: fs.readFileSync(path.join(root, 'supabase-prod-ca-2021.crt')), rejectUnauthorized: true },
  max: 3
}) : null;
const databaseState = new Map();
const databaseWrites = new Map();
fs.mkdirSync(uploadDir, { recursive: true });
fs.mkdirSync(courseContentDir, { recursive: true });
const sessions = new Map();
const port = Number(process.env.PORT) || 3000;
const paystackSecretKey = process.env.PAYSTACK_SECRET_KEY || '';
const paddleEnvironment = String(process.env.PADDLE_ENVIRONMENT || 'sandbox').trim().toLowerCase();
const paddleClientToken = String(process.env.PADDLE_CLIENT_TOKEN || '').trim();
const paddleWebhookSecret = String(process.env.PADDLE_WEBHOOK_SECRET || '').trim();
const courses = readJson(coursesFile, []);

const services = [
  { id: 'polygel-overlay', name: 'PolyGel Overlay', description: 'A strong, lightweight overlay with a smooth, natural finish.', duration: '90 min', image: '/assets/gallery/image-10.jpg' },
  { id: 'polygel-tips', name: 'PolyGel Tips', description: 'Elegant added length, shaped to suit your hands and style.', duration: '120 min', image: '/assets/gallery/image-11.jpg' },
  { id: 'acrylic-overlay', name: 'Acrylic Overlay', description: 'Durable, beautifully sculpted nails with a flawless polished finish.', duration: '90 min', image: '/assets/gallery/image-12.jpg' },
  { id: 'rubber-base', name: 'Rubber Base Overlay', description: 'Flexible reinforcement for stronger, healthier-looking natural nails.', duration: '75 min', image: '/assets/gallery/image-13.jpg' },
  { id: 'russian-manicure', name: 'Russian Manicure', description: 'Detailed cuticle care and precise preparation for a clean, refined look.', duration: '60 min', image: '/assets/gallery/image-14.jpg' }
];

function sendJson(response, status, payload) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(payload));
}

function readRawBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let length = 0;
    request.on('data', chunk => { length += chunk.length; if (length > 1e6) return reject(new Error('Request body is too large.')); chunks.push(chunk); });
    request.on('end', () => resolve(Buffer.concat(chunks)));
    request.on('error', reject);
  });
}
async function readBody(request) {
  const raw = await readRawBody(request);
  try {
    return JSON.parse(raw.toString('utf8') || '{}');
  } catch {
    throw new Error('Invalid JSON');
  }
}

function readJson(file, fallback) {
  const key = path.basename(file, '.json');
  if (databaseState.has(key)) return databaseState.get(key);
  try { return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : fallback; } catch { return fallback; }
}
function writeJson(file, data) {
  fs.mkdirSync(dataDir, { recursive: true });
  const key = path.basename(file, '.json');
  databaseState.set(key, data);
  if (!databasePool) { fs.writeFileSync(file, JSON.stringify(data, null, 2)); return Promise.resolve(); }
  const previous = databaseWrites.get(key) || Promise.resolve();
  const next = previous.catch(() => {}).then(() => databasePool.query(
    'INSERT INTO nailsbydav_app_state (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()',
    [key, JSON.stringify(data)]
  ));
  databaseWrites.set(key, next);
  return next;
}
async function initializeDatabase() {
  if (!databasePool) {
    if (process.env.NODE_ENV === 'production' || process.env.RENDER === 'true') {
      throw new Error('DATABASE_URL is required in production to keep account and booking data durable.');
    }
    return;
  }
  await databasePool.query(`CREATE TABLE IF NOT EXISTS nailsbydav_app_state (
    key text PRIMARY KEY,
    value jsonb NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT NOW()
  )`);
  for (const [key, file] of [['students', studentsFile], ['pending-registrations', pendingRegistrationsFile], ['bookings', bookingsFile], ['contacts', contactsFile]]) {
    const result = await databasePool.query('SELECT value FROM nailsbydav_app_state WHERE key = $1', [key]);
    if (result.rowCount) databaseState.set(key, result.rows[0].value);
    else {
      let legacy = [];
      try { if (fs.existsSync(file)) legacy = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) { throw new Error(`Could not read legacy ${key} data: ${error.message}`); }
      await databasePool.query('INSERT INTO nailsbydav_app_state (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO NOTHING', [key, JSON.stringify(legacy)]);
      const seeded = await databasePool.query('SELECT value FROM nailsbydav_app_state WHERE key = $1', [key]);
      databaseState.set(key, seeded.rows[0].value);
    }
  }
  console.log('PostgreSQL persistence initialized.');
}
function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  return { salt, hash: crypto.scryptSync(password, salt, 64).toString('hex') };
}
function passwordMatches(password, student) {
  const test = hashPassword(password, student.password.salt).hash;
  return crypto.timingSafeEqual(Buffer.from(test, 'hex'), Buffer.from(student.password.hash, 'hex'));
}
function cookie(request, name) {
  const parts = String(request.headers.cookie || '').split(';').map(value => value.trim());
  const match = parts.find(value => value.startsWith(`${name}=`));
  return match ? decodeURIComponent(match.slice(name.length + 1)) : '';
}
function currentStudent(request) {
  const session = sessions.get(cookie(request, 'nd_session'));
  if (!session || session.expiresAt < Date.now()) return null;
  return readJson(studentsFile, []).find(student => student.id === session.studentId) || null;
}
function currentPendingRegistration(request) {
  const session = sessions.get(cookie(request, 'nd_session'));
  if (!session || session.expiresAt < Date.now()) return null;
  return readJson(pendingRegistrationsFile, []).find(registration => registration.id === session.studentId) || null;
}
function paystackSubscriptionCode(data) {
  return typeof data.subscription === 'string'
    ? data.subscription
    : data.subscription?.subscription_code || data.subscription_code || '';
}
function paystackEventPlanCode(data) {
  return typeof data.plan === 'string' ? data.plan : data.plan?.plan_code || data.plan_code || '';
}
function courseById(id) {
  return courses.find(course => course.id === id);
}
function readPrivateCourseContent(courseId) {
  const file = path.join(courseContentDir, `${courseId}.json`);
  if (!fs.existsSync(file)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return data && data.modules ? data : null;
  } catch {
    return null;
  }
}
function getPrivateLesson(courseId, lessonId) {
  const privateCourse = readPrivateCourseContent(courseId);
  if (!privateCourse) return null;
  for (const module of privateCourse.modules || []) {
    const lesson = (module.lessons || []).find(item => item.id === lessonId);
    if (lesson) return lesson;
  }
  return null;
}
function courseLessonCount(course) {
  return (course?.modules || []).reduce((total, module) => total + module.lessons.filter(lesson => lesson.published).length, 0);
}
function publicCourse(course) {
  if (!course) return null;
  const sanitizeLesson = (lesson) => ({
    id: lesson.id,
    title: lesson.title,
    description: lesson.description || '',
    duration: lesson.duration || '',
    order: lesson.order || 1
  });

  return {
    id: course.id,
    title: course.title,
    slug: course.slug,
    shortDescription: course.shortDescription,
    summary: course.shortDescription,
    description: course.description,
    overview: course.overview || course.description || course.shortDescription,
    price: course.price,
    annualPrice: course.annualPrice,
    currency: course.currency,
    displayPrice: course.price === null || course.price === undefined || course.price === '' ? null : new Intl.NumberFormat('en-US', { style: 'currency', currency: course.currency || 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(Number(course.price)),
    displayAnnualPrice: course.annualPrice === null || course.annualPrice === undefined || course.annualPrice === '' ? null : new Intl.NumberFormat('en-US', { style: 'currency', currency: course.currency || 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(Number(course.annualPrice)),
    duration: course.duration,
    level: course.level,
    category: course.category,
    instructor: course.instructor && !/coming soon/i.test(course.instructor.name || '') ? {
      name: course.instructor.name,
      role: course.instructor.role || '',
      bio: course.instructor.bio || '',
      image: course.instructor.image || ''
    } : null,
    requirements: Array.isArray(course.requirements) ? course.requirements : [],
    learningOutcomes: Array.isArray(course.learningOutcomes) ? course.learningOutcomes : [],
    materials: Array.isArray(course.materials) ? course.materials.map(material => ({
      category: material.category || material.type || 'Materials',
      module: material.module || '',
      title: material.title || '',
      summary: material.summary || '',
      type: material.type || 'Materials'
    })) : [],
    faq: Array.isArray(course.faq) ? course.faq.map(item => ({
      question: item.question || '',
      answer: item.answer || ''
    })) : [],
    completionRequirements: course.completionRequirements || { lessonsCompleted: 0, requiredAssignments: 0, requiredQuizzes: 0, minimumQuizScore: 70 },
    thumbnail: course.thumbnail,
    image: course.thumbnail,
    modules: (course.modules || []).map(module => ({
      id: module.id,
      title: module.title,
      description: module.description || '',
      learningObjectives: Array.isArray(module.learningObjectives) ? module.learningObjectives : [],
      duration: module.duration || '',
      order: module.order,
      lessons: (module.lessons || []).filter(lesson => lesson.published !== false).map(sanitizeLesson)
    }))
  };
}
function studentView(student) {
  const allCourseIds = courses.map(course => course.id);
  const selectedCourse = student.selectedCourse && allCourseIds.includes(student.selectedCourse) ? student.selectedCourse : 'beginner';
  const courseIds = [selectedCourse];
  const paymentStatus = String(student.paymentStatus || 'pending').toUpperCase();
  const subscriptionStatus = String(student.subscriptionStatus || (hasPaid(student) ? 'ACTIVE' : 'INACTIVE')).toUpperCase();
  const paidCourse = hasPaid(student) ? selectedCourse : null;
  return { id: student.id, name: student.name, email: student.email, phone: student.phone || '', selectedCourse, paymentStatus, subscriptionStatus, subscriptionEndsAt: student.subscriptionEndsAt || null, materials: paidCourse ? courseById(paidCourse)?.materials || [] : [], courses: courseIds.map((id, index) => {
    const course = courseById(id);
    const completed = Boolean(student.progress && student.progress[id]);
    const previousComplete = index === 0 || Boolean(student.progress && student.progress[courseIds[index - 1]]);
    const progressValue = student.progress && student.progress[id];
    const lessons = courseLessonCount(course);
    const completedLessons = typeof progressValue === 'number' ? Math.min(progressValue, lessons) : (progressValue && progressValue.completedLessons ? Math.min(Number(progressValue.completedLessons), lessons) : (completed ? lessons : 0));
    let lessonPosition = 0;
    const modules = hasPaid(student) ? (course?.modules || []).map(module => ({
      id: module.id,
      title: module.title,
      description: module.description || '',
      order: module.order,
      lessons: module.lessons.filter(lesson => lesson.published).map(lesson => {
      const position = lessonPosition++;
      return { id: lesson.id, title: lesson.title, duration: lesson.duration || '', completed: position < completedLessons, locked: position > completedLessons };
      })
    })) : [];
    return { id, title: course?.title || 'Course unavailable', lessons, completedLessons, completed: lessons > 0 && completedLessons >= lessons, locked: !previousComplete, modules, progressTrackingAvailable: lessons > 0 };
  }) };
}
function beginSession(response, studentId) {
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, { studentId, expiresAt: Date.now() + 1000 * 60 * 60 * 24 * 14 });
  response.setHeader('Set-Cookie', `nd_session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=1209600`);
}

function parseMultipartForm(request) {
  return new Promise((resolve, reject) => {
    const header = request.headers['content-type'] || '';
    const boundaryMatch = header.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
    if (!boundaryMatch) return reject(new Error('Missing multipart boundary.'));
    const boundary = `--${(boundaryMatch[1] || boundaryMatch[2]).trim()}`;
    const chunks = [];
    request.on('data', chunk => chunks.push(Buffer.from(chunk)));
    request.on('error', reject);
    request.on('end', () => {
      const payload = Buffer.concat(chunks);
      const parts = payload.toString('binary').split(boundary);
      const form = { fields: {}, files: {} };
      for (const part of parts) {
        const trimmed = part.replace(/^\r\n/, '').replace(/\r\n--$/g, '').replace(/\n--$/g, '');
        if (!trimmed || trimmed === '--') continue;
        const separatorIndex = trimmed.indexOf('\r\n\r\n');
        if (separatorIndex === -1) continue;
        const headers = trimmed.slice(0, separatorIndex).replace(/\r\n/g, '\n');
        const body = Buffer.from(trimmed.slice(separatorIndex + 4), 'binary');
        const disposition = headers.split('\n').find(line => line.toLowerCase().startsWith('content-disposition:')) || '';
        const nameMatch = disposition.match(/name="([^"]+)"/i);
        const filenameMatch = disposition.match(/filename="([^"]*)"/i);
        const fieldName = nameMatch ? nameMatch[1] : '';
        if (!fieldName) continue;
        const cleaned = body.subarray(0, Math.max(0, body.length - 2));
        if (filenameMatch && filenameMatch[1]) {
          const originalName = filenameMatch[1].replace(/[^a-zA-Z0-9_.-]/g, '_');
          const safeName = `${Date.now()}-${originalName}`;
          const filePath = path.join(uploadDir, safeName);
          fs.writeFileSync(filePath, cleaned);
          form.files[fieldName] = { filename: originalName, path: filePath, url: `/uploads/${safeName}` };
        } else {
          form.fields[fieldName] = cleaned.toString('utf8').trim();
        }
      }
      resolve(form);
    });
  });
}

function serveFile(request, response, pathname) {
  const aliases = {
    '/pricing': '/pricing.html',
    '/terms': '/terms.html',
    '/privacy': '/privacy.html',
    '/refunds': '/refunds.html'
  };
  const requested = pathname === '/' ? '/index.html' : (aliases[pathname] || pathname);
  const filePath = path.normalize(path.join(publicDir, requested));
  if (!filePath.startsWith(publicDir)) return sendJson(response, 403, { error: 'Forbidden' });

  fs.readFile(filePath, (error, content) => {
    if (error) return sendJson(response, 404, { error: 'Not found' });
    const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml', '.mp4': 'video/mp4', '.webm': 'video/webm' };
    response.writeHead(200, { 'Content-Type': `${types[path.extname(filePath)] || 'application/octet-stream'}; charset=utf-8` });
    response.end(content);
  });
}

const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, `http://${request.headers.host}`);

  if (url.pathname === '/api/courses' && request.method === 'GET') return sendJson(response, 200, courses.filter(course => course.published && course.availableForEnrollment !== false).sort((first, second) => Number(first.price) - Number(second.price)).map(publicCourse));
  const courseDetailsMatch = url.pathname.match(/^\/api\/courses\/([^/]+)$/);
  if (courseDetailsMatch && request.method === 'GET') {
    const course = courses.find(item => item.published && item.availableForEnrollment !== false && (item.id === courseDetailsMatch[1] || item.slug === courseDetailsMatch[1]));
    return course ? sendJson(response, 200, publicCourse(course)) : sendJson(response, 404, { error: 'Course not found.' });
  }
  const protectedLessonMatch = url.pathname.match(/^\/api\/student\/courses\/([^/]+)\/lessons\/([^/]+)$/);
  if (protectedLessonMatch && request.method === 'GET') {
    const student = currentStudent(request);
    const courseId = protectedLessonMatch[1];
    const lessonId = protectedLessonMatch[2];
    if (!student) return sendJson(response, 401, { error: 'Please log in to access course lessons.' });
    const course = courseById(courseId);
    if (!course || !course.published) return sendJson(response, 404, { error: 'Course not found.' });
    if (!hasPaid(student) || student.selectedCourse !== courseId) return sendJson(response, 403, { error: 'Your account does not have access to this course.' });
    const lesson = getPrivateLesson(courseId, lessonId);
    if (!lesson) return sendJson(response, 404, { error: 'Lesson not found.' });
    let lessonNumber = 0;
    let moduleTitle = '';
    for (const module of course.modules || []) {
      const index = (module.lessons || []).findIndex(item => item.id === lessonId && item.published !== false);
      if (index >= 0) {
        lessonNumber += index + 1;
        moduleTitle = module.title;
        break;
      }
      lessonNumber += (module.lessons || []).filter(item => item.published !== false).length;
    }
    if (!lessonNumber) return sendJson(response, 404, { error: 'Lesson not found.' });
    return sendJson(response, 200, {
      courseId: course.id,
      lessonId: lesson.id,
      lessonNumber,
      moduleTitle,
      title: lesson.title,
      duration: lesson.duration || '',
      overview: lesson.overview || '',
      learningObjectives: Array.isArray(lesson.learningObjectives) ? lesson.learningObjectives : [],
      content: lesson.content || '',
      practicalWorkflow: lesson.practicalWorkflow || '',
      commonMistakes: Array.isArray(lesson.commonMistakes) ? lesson.commonMistakes : [],
      assignment: lesson.assignment || null,
      knowledgeCheck: lesson.knowledgeCheck || null,
      safetyNote: lesson.safetyNote || '',
      keyTerms: Array.isArray(lesson.keyTerms) ? lesson.keyTerms : [],
      video: lesson.video || { status: 'coming_soon', url: null, thumbnail: null, duration: null },
      diagram: lesson.diagram || { status: 'coming_soon', image: null, alt: 'Educational diagram coming soon' },
      resource: lesson.resource || { status: 'coming_soon', type: 'worksheet', url: null, title: 'Worksheet/checklist coming soon' }
    });
  }
  if (url.pathname === '/api/services' && request.method === 'GET') return sendJson(response, 200, services);
  if (url.pathname === '/api/upload-video' && request.method === 'POST') {
    try {
      const contentType = request.headers['content-type'] || '';
      if (!contentType.includes('multipart/form-data')) return sendJson(response, 400, { error: 'Invalid upload format.' });
      const form = await parseMultipartForm(request);
      const file = form.files.video;
      if (!file || !file.url) return sendJson(response, 400, { error: 'No video file was received.' });
      return sendJson(response, 201, { message: 'Video uploaded successfully.', url: file.url, filename: file.filename });
    } catch (error) {
      return sendJson(response, 400, { error: error.message });
    }
  }

  if (url.pathname === '/api/bookings' && request.method === 'POST') {
    try {
      const booking = await readBody(request);
      const required = ['name', 'email', 'service', 'date'];
      if (required.some(field => !String(booking[field] || '').trim())) return sendJson(response, 400, { error: 'Please complete all required fields.' });
      const existing = readJson(bookingsFile, []);
      const saved = { id: `booking_${Date.now()}`, ...booking, createdAt: new Date().toISOString() };
      await writeJson(bookingsFile, [...existing, saved]);
      return sendJson(response, 201, { message: 'Your request is in. We will confirm your appointment shortly.', booking: saved });
    } catch (error) {
      return sendJson(response, 400, { error: error.message });
    }
  }

  if (url.pathname === '/api/contact' && request.method === 'POST') {
    try {
      const contact = await readBody(request);
      const required = ['name', 'email', 'topic', 'message'];
      if (required.some(field => !String(contact[field] || '').trim())) return sendJson(response, 400, { error: 'Please complete all required fields.' });
      const existing = readJson(contactsFile, []);
      const saved = { id: `contact_${Date.now()}`, ...contact, createdAt: new Date().toISOString() };
      await writeJson(contactsFile, [...existing, saved]);
      return sendJson(response, 201, { message: 'Thanks, your enquiry is in. We will be in touch soon.', contact: saved });
    } catch (error) {
      return sendJson(response, 400, { error: error.message });
    }
  }

  if (url.pathname === '/api/auth/signup' && request.method === 'POST') {
    try {
      const body = await readBody(request);
      const name = String(body.name || '').trim(), email = String(body.email || '').trim().toLowerCase(), phone = String(body.phone || '').trim(), password = String(body.password || ''), selectedCourse = String(body.course || '').trim(), billingCycle = String(body.billingCycle || 'monthly').trim().toLowerCase();
      if (body.termsAccepted !== true) return sendJson(response, 400, { error: 'Please agree to the Terms of Service and Privacy Policy before creating an account.' });
      if (!['monthly', 'annual'].includes(billingCycle)) return sendJson(response, 400, { error: 'Please choose a valid billing cycle.' });
      if (!name || !/^\S+@\S+\.\S+$/.test(email) || !phone || !courses.some(course => course.id === selectedCourse && course.published && course.availableForEnrollment !== false) || password.length < 8) return sendJson(response, 400, { error: 'Please complete every field, choose a course, and use a password with at least 8 characters.' });
      const students = readJson(studentsFile, []);
      if (students.some(student => student.email === email)) return sendJson(response, 409, { error: 'An account already exists for this email. Please log in.' });
      const pendingRegistrations = readJson(pendingRegistrationsFile, []);
      const existingRegistration = pendingRegistrations.find(registration => registration.email === email);
      const registration = {
        id: existingRegistration?.id || `student_${crypto.randomUUID()}`,
        name,
        email,
        phone,
        selectedCourse,
        billingCycle,
        paymentProvider: 'paddle',
        termsAccepted: true,
        termsAcceptedAt: new Date().toISOString(),
        termsVersion: '2026-10-13',
        password: hashPassword(password),
        createdAt: existingRegistration?.createdAt || new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };
      const nextRegistrations = existingRegistration
        ? pendingRegistrations.map(item => item.id === registration.id ? registration : item)
        : [...pendingRegistrations, registration];
      await writeJson(pendingRegistrationsFile, nextRegistrations); beginSession(response, registration.id);
      return sendJson(response, 201, { paymentRequired: true, user: { id: registration.id, name: registration.name, email: registration.email } });
    } catch { return sendJson(response, 400, { error: 'We could not create your account. Please try again.' }); }
  }
  if (url.pathname === '/api/auth/login' && request.method === 'POST') {
    try {
      const body = await readBody(request), email = String(body.email || '').trim().toLowerCase(), password = String(body.password || '');
      const students = readJson(studentsFile, []), student = students.find(item => item.email === email);
      if (!student || !passwordMatches(password, student)) return sendJson(response, 401, { error: 'The email or password is incorrect.' });
      student.lastLoginAt = new Date().toISOString(); await writeJson(studentsFile, students); beginSession(response, student.id);
      if (!hasPaid(student)) return sendJson(response, 402, { error: 'An active subscription is required before entering the Student Area.', paymentRequired: true });
      return sendJson(response, 200, { user: studentView(student) });
    } catch { return sendJson(response, 400, { error: 'We could not sign you in. Please try again.' }); }
  }
  if (url.pathname === '/api/auth/logout' && request.method === 'POST') {
    sessions.delete(cookie(request, 'nd_session')); response.setHeader('Set-Cookie', 'nd_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0'); return sendJson(response, 200, { message: 'Signed out.' });
  }
  if (url.pathname === '/api/auth/me' && request.method === 'GET') {
    const student = currentStudent(request);
    if (!student && currentPendingRegistration(request)) return sendJson(response, 402, { error: 'Complete a successful subscription before your student account is created.', paymentRequired: true });
    if (!student) return sendJson(response, 401, { error: 'Please log in.' });
    if (!hasPaid(student)) return sendJson(response, 402, { error: 'An active subscription is required before entering the Student Area.', paymentRequired: true });
    return sendJson(response, 200, { user: studentView(student) });
  }
  if (url.pathname === '/api/paddle/checkout' && request.method === 'GET') {
    const student = currentStudent(request) || currentPendingRegistration(request);
    if (!student) return sendJson(response, 401, { error: 'Please register or log in before subscribing.' });
    if (!['sandbox', 'production'].includes(paddleEnvironment)) return sendJson(response, 503, { error: 'PADDLE_ENVIRONMENT must be set to sandbox or production.' });
    if (!paddleClientToken) return sendJson(response, 503, { error: 'Paddle checkout is not configured yet. Add PADDLE_CLIENT_TOKEN to the server environment.' });
    const courseId = student.selectedCourse || 'beginner';
    const billingCycle = student.billingCycle === 'annual' ? 'annual' : 'monthly';
    const selectedCourse = courseById(courseId);
    if (!selectedCourse?.published || selectedCourse.availableForEnrollment === false) return sendJson(response, 400, { error: 'Subscription is unavailable for this course.' });
    const priceId = getPaddlePriceId(courseId, billingCycle, paddleEnvironment);
    if (!priceId) return sendJson(response, 503, { error: `Paddle ${billingCycle} price is not configured for this course.` });
    return sendJson(response, 200, {
      environment: paddleEnvironment,
      clientToken: paddleClientToken,
      priceId,
      email: student.email,
      customData: { studentId: student.id, courseId, billingCycle }
    });
  }
  if (url.pathname === '/api/paddle/webhook' && request.method === 'POST') {
    if (!paddleWebhookSecret) return sendJson(response, 503, { error: 'Paddle webhook is not configured. Add PADDLE_WEBHOOK_SECRET to the server environment.' });
    try {
      const raw = await readRawBody(request);
      if (!verifyPaddleSignature(raw, request.headers['paddle-signature'], paddleWebhookSecret)) {
        return sendJson(response, 400, { error: 'Invalid Paddle webhook signature.' });
      }

      const event = JSON.parse(raw.toString('utf8'));
      const eventType = String(event.event_type || '');
      const supportedEvents = ['transaction.completed', 'subscription.created', 'subscription.updated', 'subscription.canceled'];
      if (!supportedEvents.includes(eventType)) return sendJson(response, 200, { received: true });
      if (!event.event_id || !event.occurred_at || !event.data) return sendJson(response, 400, { error: 'Paddle webhook event is missing required fields.' });

      const data = event.data;
      const customData = data.custom_data || {};
      const customerEmail = String(data.customer?.email || data.customer_email || data.billing_details?.email || '').trim().toLowerCase();
      const subscriptionId = eventType.startsWith('subscription.') ? data.id : data.subscription_id;
      const priceId = (Array.isArray(data.items) ? data.items : [])
        .map(item => item.price_id || item.price?.id)
        .find(Boolean);
      const coursePlan = priceId ? getCourseByPaddlePriceId(priceId, paddleEnvironment) : null;
      const students = readJson(studentsFile, []);
      const pendingRegistrations = readJson(pendingRegistrationsFile, []);
      const customStudentIndex = customData.studentId ? students.findIndex(item => item.id === customData.studentId) : -1;
      const subscriptionStudentIndex = subscriptionId ? students.findIndex(item => item.paddleSubscriptionId === subscriptionId) : -1;
      const emailStudentIndex = customerEmail ? students.findIndex(item => item.email === customerEmail) : -1;
      if ((customStudentIndex >= 0 && subscriptionStudentIndex >= 0 && customStudentIndex !== subscriptionStudentIndex) ||
          (customStudentIndex >= 0 && emailStudentIndex >= 0 && customStudentIndex !== emailStudentIndex) ||
          (subscriptionStudentIndex >= 0 && emailStudentIndex >= 0 && subscriptionStudentIndex !== emailStudentIndex)) {
        return sendJson(response, 400, { error: 'Paddle webhook student and subscription did not match.' });
      }
      let index = customStudentIndex >= 0 ? customStudentIndex : subscriptionStudentIndex >= 0 ? subscriptionStudentIndex : emailStudentIndex;
      let createdFromPendingRegistration = false;
      let matchedPendingRegistration = null;
      if (index < 0) {
        if (eventType !== 'transaction.completed' || String(data.status || '').toLowerCase() !== 'completed' || !coursePlan || !subscriptionId || !customerEmail) {
          return sendJson(response, 200, { received: true });
        }
        const pendingById = customData.studentId
          ? pendingRegistrations.find(registration => registration.id === customData.studentId)
          : null;
        matchedPendingRegistration = pendingById || pendingRegistrations.find(registration => registration.email === customerEmail) || null;
        if (!matchedPendingRegistration || matchedPendingRegistration.email !== customerEmail) return sendJson(response, 200, { received: true });
        if ((customData.courseId && customData.courseId !== coursePlan.courseId) ||
            (customData.billingCycle && customData.billingCycle !== coursePlan.billingCycle) ||
            matchedPendingRegistration.selectedCourse !== coursePlan.courseId ||
            matchedPendingRegistration.billingCycle !== coursePlan.billingCycle) {
          return sendJson(response, 400, { error: 'Paddle webhook price details did not match the pending registration.' });
        }
        students.push({
          ...matchedPendingRegistration,
          paymentStatus: 'PENDING',
          paddlePaymentConfirmed: false,
          subscriptionStatus: 'PENDING',
          subscriptionStartsAt: null,
          subscriptionEndsAt: null,
          progress: {},
          lastLoginAt: new Date().toISOString()
        });
        index = students.length - 1;
        createdFromPendingRegistration = true;
      }

      const student = students[index];
      const expectedCourse = coursePlan?.courseId || student.selectedCourse;
      const expectedCycle = coursePlan?.billingCycle || student.billingCycle;
      const existingSubscription = Boolean(subscriptionId && student.paddleSubscriptionId === subscriptionId);
      if (coursePlan && (
        (customStudentIndex >= 0 && customData.studentId && customData.studentId !== student.id) ||
        (customData.courseId && customData.courseId !== coursePlan.courseId) ||
        (customData.billingCycle && customData.billingCycle !== coursePlan.billingCycle) ||
        (existingSubscription && student.paddlePriceId && student.paddlePriceId !== priceId) ||
        (eventType === 'transaction.completed' && !existingSubscription &&
          (student.selectedCourse !== expectedCourse || student.billingCycle !== expectedCycle))
      )) {
        return sendJson(response, 400, { error: 'Paddle webhook price details did not match the student subscription.' });
      }

      const occurredAt = new Date(event.occurred_at);
      if (Number.isNaN(occurredAt.getTime())) return sendJson(response, 400, { error: 'Paddle webhook event has an invalid occurred_at timestamp.' });
      const processedEvents = Array.isArray(student.paddleEventIds) ? student.paddleEventIds : [];
      if (processedEvents.includes(event.event_id)) return sendJson(response, 200, { received: true, duplicate: true });

      const previousEventAt = Date.parse(student.paddleLastEventAt || '');
      const isStaleEvent = Number.isFinite(previousEventAt) && occurredAt.getTime() < previousEventAt;
      if (!isStaleEvent || eventType === 'transaction.completed') {
        if (subscriptionId) student.paddleSubscriptionId = subscriptionId;
        if (priceId && coursePlan) student.paddlePriceId = priceId;

        if (eventType === 'transaction.completed') {
          if (!coursePlan || !subscriptionId) return sendJson(response, 400, { error: 'Paddle transaction did not include a recognized subscription price.' });
          const previousPaddlePaymentConfirmed = Boolean(student.paddlePaymentConfirmed);
          student.paymentProvider = 'paddle';
          student.paymentStatus = 'COMPLETE';
          student.paymentReference = data.id;
          student.paddleCustomerId = data.customer_id || student.paddleCustomerId || null;
          student.paddlePaymentConfirmed = true;
          if (!isStaleEvent) {
            const now = new Date();
            const billingPeriodEnd = Date.parse(data.billing_period?.ends_at || '');
            const existingEnd = new Date(student.subscriptionEndsAt || 0);
            const periodStart = previousPaddlePaymentConfirmed && existingEnd.getTime() > now.getTime() ? existingEnd : now;
            const expiresAt = Number.isFinite(billingPeriodEnd) && billingPeriodEnd > now.getTime()
              ? new Date(billingPeriodEnd)
              : getSubscriptionPeriodEnd(periodStart, coursePlan.billingCycle);
            student.selectedCourse = coursePlan.courseId;
            student.billingCycle = coursePlan.billingCycle;
            student.subscriptionBillingCycle = coursePlan.billingCycle;
            student.subscriptionStatus = 'ACTIVE';
            student.subscriptionStartsAt = student.subscriptionStartsAt || data.billing_period?.starts_at || now.toISOString();
            student.subscriptionEndsAt = expiresAt.toISOString();
          }
        } else if (eventType === 'subscription.created' || eventType === 'subscription.updated' || eventType === 'subscription.canceled') {
          if (coursePlan && student.selectedCourse && student.selectedCourse !== expectedCourse) {
            return sendJson(response, 400, { error: 'Paddle subscription course did not match the student enrollment.' });
          }
          student.paymentProvider = 'paddle';
          const status = String(data.status || (eventType === 'subscription.canceled' ? 'canceled' : '')).toLowerCase();
          const scheduledCancelAt = data.scheduled_change?.action === 'cancel' ? Date.parse(data.scheduled_change.effective_at || '') : NaN;
          const currentPeriodEnd = Date.parse(data.current_billing_period?.ends_at || '');
          if (Number.isFinite(scheduledCancelAt) && scheduledCancelAt > Date.now()) {
            student.subscriptionStatus = 'ACTIVE';
            student.subscriptionEndsAt = new Date(scheduledCancelAt).toISOString();
          } else if (status === 'canceled' || status === 'paused') {
            student.subscriptionStatus = status.toUpperCase();
            student.subscriptionEndsAt = new Date().toISOString();
          } else {
            if (status) student.subscriptionStatus = status.toUpperCase();
            if (Number.isFinite(currentPeriodEnd)) student.subscriptionEndsAt = new Date(currentPeriodEnd).toISOString();
          }
        }

        if (!isStaleEvent) student.paddleLastEventAt = occurredAt.toISOString();
      }
      student.paddleEventIds = [...processedEvents, event.event_id].slice(-500);
      students[index] = student;
      await writeJson(studentsFile, students);
      if (createdFromPendingRegistration && matchedPendingRegistration) {
        await writeJson(pendingRegistrationsFile, pendingRegistrations.filter(registration => registration.id !== matchedPendingRegistration.id));
      }
      return sendJson(response, 200, { received: true });
    } catch (error) {
      return sendJson(response, 400, { error: `Invalid Paddle webhook: ${error.message}` });
    }
  }
  if (url.pathname === '/api/paystack/webhook' && request.method === 'POST') {
    if (!paystackSecretKey) return sendJson(response, 503, { error: 'Paystack webhook is not configured.' });
    try {
      const raw = await readRawBody(request);
      const signature = crypto.createHmac('sha512', paystackSecretKey).update(raw).digest('hex');
      if (!request.headers['x-paystack-signature'] || !crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(String(request.headers['x-paystack-signature'])))) {
        return sendJson(response, 400, { error: 'Invalid Paystack webhook signature.' });
      }
      const event = JSON.parse(raw.toString('utf8'));
      if (event.event === 'subscription.create') {
        const planCode = paystackEventPlanCode(event.data || {});
        const subscriptionCode = paystackSubscriptionCode(event.data || {});
        const email = String(event.data?.customer?.email || '').toLowerCase();
        if (planCode && subscriptionCode && email) {
          const students = readJson(studentsFile, []);
          const matches = students.map((item, studentIndex) => ({ item, studentIndex })).filter(({ item }) =>
            item.email === email && item.paystackPlanCode === planCode && (item.paystackReference || item.subscriptionStatus === 'ACTIVE')
          );
          if (matches.length === 1) {
            students[matches[0].studentIndex].paystackSubscriptionCode = subscriptionCode;
            await writeJson(studentsFile, students);
          }
        }
        return sendJson(response, 200, { received: true });
      }
      if (event.event === 'charge.success' && event.data?.status === 'success') {
        const students = readJson(studentsFile, []);
        const subscriptionCode = paystackSubscriptionCode(event.data);
        const eventPlanCode = paystackEventPlanCode(event.data);
        let index = students.findIndex(item => item.paystackReference === event.data.reference);
        const isInitialPayment = index >= 0;
        if (!isInitialPayment && subscriptionCode) {
          index = students.findIndex(item => item.paystackSubscriptionCode === subscriptionCode);
        }
        if (!isInitialPayment && index < 0 && !subscriptionCode && eventPlanCode) {
          const email = String(event.data.customer?.email || '').toLowerCase();
          const matches = students.map((item, studentIndex) => ({ item, studentIndex })).filter(({ item }) =>
            item.email === email && item.subscriptionStatus === 'ACTIVE' && item.paystackPlanCode === eventPlanCode
          );
          if (matches.length === 1) index = matches[0].studentIndex;
        }
        if (index >= 0) {
          const student = students[index];
          const expectedAmount = isInitialPayment ? student.paystackExpectedAmount : student.paystackSubscriptionExpectedAmount;
          const expectedCurrency = isInitialPayment ? student.paystackExpectedCurrency : student.paystackSubscriptionExpectedCurrency;
          const metadataMatches = !isInitialPayment || (
            event.data.metadata?.studentId === student.id &&
            event.data.metadata?.course === student.selectedCourse &&
            event.data.metadata?.billingCycle === student.billingCycle
          );
          if (Number(event.data.amount) !== Number(expectedAmount) || String(event.data.currency || '').toUpperCase() !== String(expectedCurrency || '').toUpperCase() || !metadataMatches || (eventPlanCode && eventPlanCode !== student.paystackPlanCode)) {
            return sendJson(response, 400, { error: 'Paystack payment details did not match the pending checkout.' });
          }
          const now = new Date();
          const billingCycle = student.billingCycle === 'annual' ? 'annual' : 'monthly';
          const existingEnd = new Date(student.subscriptionEndsAt || 0);
          const periodStart = !isInitialPayment && existingEnd.getTime() > now.getTime() ? existingEnd : now;
          const expires = getSubscriptionPeriodEnd(periodStart, billingCycle);
          students[index].paymentStatus = 'COMPLETE';
          students[index].subscriptionStatus = 'ACTIVE';
          students[index].subscriptionStartsAt = students[index].subscriptionStartsAt || now.toISOString();
          students[index].subscriptionEndsAt = expires.toISOString();
          students[index].paymentReference = event.data.reference;
          students[index].subscriptionBillingCycle = billingCycle;
          if (subscriptionCode) students[index].paystackSubscriptionCode = subscriptionCode;
          if (isInitialPayment) {
            students[index].paystackSubscriptionExpectedAmount = student.paystackExpectedAmount;
            students[index].paystackSubscriptionExpectedCurrency = student.paystackExpectedCurrency;
          }
          students[index].paystackReference = null;
          students[index].paystackExpectedAmount = null;
          students[index].paystackExpectedCurrency = null;
          await writeJson(studentsFile, students);
        }
      }
      return sendJson(response, 200, { received: true });
    } catch (error) {
      return sendJson(response, 400, { error: `Invalid Paystack webhook: ${error.message}` });
    }
  }
  if (url.pathname === '/api/student/profile' && request.method === 'POST') {
    try {
      const student = currentStudent(request);
      if (!student) return sendJson(response, 401, { error: 'Please log in to update your profile.' });
      const body = await readBody(request);
      const name = String(body.name || '').trim();
      const email = String(body.email || '').trim().toLowerCase();
      const phone = String(body.phone || '').trim();
      if (!name || !/^\S+@\S+\.\S+$/.test(email) || !phone) return sendJson(response, 400, { error: 'Please complete your name, email, and phone number.' });
      const students = readJson(studentsFile, []);
      if (students.some(item => item.id !== student.id && item.email === email)) return sendJson(response, 409, { error: 'That email address is already in use.' });
      student.name = name; student.email = email; student.phone = phone;
      const index = students.findIndex(item => item.id === student.id); students[index] = student; await writeJson(studentsFile, students);
      return sendJson(response, 200, { message: 'Profile updated successfully.', user: studentView(student) });
    } catch { return sendJson(response, 400, { error: 'We could not update your profile.' }); }
  }
  const completeMatch = url.pathname.match(/^\/api\/student\/courses\/([a-z-]+)\/complete$/);
  if (completeMatch && request.method === 'POST') {
    const student = currentStudent(request), courseId = completeMatch[1], order = courses.map(course => course.id);
    if (!student) return sendJson(response, 401, { error: 'Please log in to update progress.' });
    if (!hasPaid(student)) return sendJson(response, 402, { error: 'An active subscription is required before continuing your course.', paymentRequired: true });
    const position = order.indexOf(courseId);
    const course = courseById(courseId), lessonCount = courseLessonCount(course);
    if (!course?.published || position < 0 || (student.selectedCourse && student.selectedCourse !== courseId)) return sendJson(response, 403, { error: 'This course is not part of your enrollment.' });
    student.progress = student.progress || {};
    if (position > 0 && !student.progress[order[position - 1]]) return sendJson(response, 403, { error: 'Complete the previous course to unlock this course.' });
    const currentLessons = typeof student.progress[courseId] === 'number' ? student.progress[courseId] : 0;
    if (currentLessons >= lessonCount) return sendJson(response, 400, { error: 'All lessons in this course are already complete.' });
    student.progress[courseId] = currentLessons + 1;
    const students = readJson(studentsFile, []), index = students.findIndex(item => item.id === student.id);
    students[index] = student; await writeJson(studentsFile, students);
    return sendJson(response, 200, { user: studentView(student) });
  }
  const lessonCompleteMatch = url.pathname.match(/^\/api\/student\/courses\/([a-z-]+)\/lessons\/(\d+)\/complete$/);
  if (lessonCompleteMatch && request.method === 'POST') {
    const student = currentStudent(request), courseId = lessonCompleteMatch[1], lessonNumber = Number(lessonCompleteMatch[2]);
    if (!student) return sendJson(response, 401, { error: 'Please log in to update progress.' });
    if (!hasPaid(student)) return sendJson(response, 402, { error: 'An active subscription is required before continuing your course.', paymentRequired: true });
    const course = courseById(courseId), lessonCount = courseLessonCount(course);
    if (!course?.published || (student.selectedCourse && student.selectedCourse !== courseId)) return sendJson(response, 403, { error: 'This lesson is not part of your enrollment.' });
    if (lessonNumber < 1 || lessonNumber > lessonCount) return sendJson(response, 400, { error: 'Lesson not found.' });
    const currentProgress = student.progress && typeof student.progress[courseId] === 'number' ? student.progress[courseId] : 0;
    if (lessonNumber > currentProgress + 1) return sendJson(response, 403, { error: 'Complete the previous lesson first.' });
    student.progress = student.progress || {}; student.progress[courseId] = lessonNumber;
    const students = readJson(studentsFile, []), index = students.findIndex(item => item.id === student.id); students[index] = student; await writeJson(studentsFile, students);
    return sendJson(response, 200, { user: studentView(student) });
  }

  serveFile(request, response, url.pathname);
});

initializeDatabase().then(() => server.listen(port, () => console.log(`NailsByDav running at http://localhost:${port}`))).catch(error => {
  console.error('Could not initialize durable storage:', error.message);
  process.exit(1);
});
