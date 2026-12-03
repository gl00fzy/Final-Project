// ═══════════════════════════════════════════════════════════════
// scanner.js  —  OMR Answer Sheet Scanner (Fixed Corner Detection)
// ═══════════════════════════════════════════════════════════════

let video          = document.getElementById('video');
let canvasOutput   = document.getElementById('canvasOutput');
let ctx            = canvasOutput.getContext('2d');
let debugCanvas    = document.getElementById('debug-canvas');
let videoWrapper   = document.getElementById('video-wrapper');
let statusIndicator = document.getElementById('statusIndicator');

let streaming  = false;
let dst        = null;
let gray       = null;

// Hidden canvas for iOS-compatible frame capture (no cv.VideoCapture)
let _captureCanvas = document.createElement('canvas');
let _captureCtx    = _captureCanvas.getContext('2d', { willReadFrequently: true });

// ── Audio ─────────────────────────────────────────────────────
const AudioCtx = window.AudioContext || window.webkitAudioContext;
let _audioCtx = null;
function playBeep() {
    try {
        if (!_audioCtx) _audioCtx = new AudioCtx();
        const osc  = _audioCtx.createOscillator();
        const gain = _audioCtx.createGain();
        osc.connect(gain);
        gain.connect(_audioCtx.destination);
        osc.type = 'sine';
        osc.frequency.setValueAtTime(880, _audioCtx.currentTime);
        gain.gain.setValueAtTime(0.3, _audioCtx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.0001, _audioCtx.currentTime + 0.3);
        osc.start(_audioCtx.currentTime);
        osc.stop(_audioCtx.currentTime + 0.3);
    } catch(e) {}
}

// ── OpenCV ready ──────────────────────────────────────────────
function onOpenCvReady() {
    statusIndicator.textContent = 'กำลังเปิดกล้อง กรุณารอสักครู่...';
    if (window.dbg) dbg('OpenCV script loaded, waiting for WASM init...', 'ok');
    cv['onRuntimeInitialized'] = () => {
        if (window.dbg) dbg('OpenCV WASM ready!', 'ok');
        startCamera();
    };
}

// ── Camera start ──────────────────────────────────────────────
function startCamera() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        statusIndicator.textContent = 'เบราว์เซอร์ไม่รองรับการเปิดกล้อง (ตรวจสอบ HTTPS)';
        return;
    }
    navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment', width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false
    })
    .then(stream => {
        if (window.dbg) dbg('Camera stream started', 'ok');
        video.srcObject = stream; video.play(); streaming = true;
    })
    .catch(err => {
        console.error('Camera error:', err);
        if (window.dbg) dbg('Camera ERROR: ' + err.message, 'err');
        statusIndicator.textContent = 'ไม่สามารถเปิดกล้องได้';
    });

    // iOS WebKit (Chrome/Safari on iPhone) fires canplay before videoWidth is ready.
    // We poll until we get valid dimensions before initializing OpenCV mats.
    let _loopStarted = false;

    function tryStartLoop() {
        if (_loopStarted) return;
        if (!video.videoWidth || !video.videoHeight) {
            // Not ready yet — retry in 100ms
            if (window.dbg) dbg('Waiting for video dimensions... (' + video.videoWidth + 'x' + video.videoHeight + ')', 'warn');
            setTimeout(tryStartLoop, 100);
            return;
        }
        _loopStarted = true;
        initMats();
        if (window.dbg) dbg('Video ready: ' + video.videoWidth + 'x' + video.videoHeight + ' px', 'ok');
        statusIndicator.textContent = 'เล็งกล้องให้เห็นสี่เหลี่ยมครบ 4 มุม...';
        requestAnimationFrame(processVideo);
    }

    // Listen to multiple events — iOS needs both
    video.addEventListener('loadedmetadata', tryStartLoop, false);
    video.addEventListener('canplay',        tryStartLoop, false);
    video.addEventListener('playing',        tryStartLoop, false);
}

function initMats() {
    if (dst)  dst.delete();
    if (gray) gray.delete();
    const w = video.videoWidth, h = video.videoHeight;
    canvasOutput.width  = w;
    canvasOutput.height = h;
    _captureCanvas.width  = w;
    _captureCanvas.height = h;
    dst  = new cv.Mat(h, w, cv.CV_8UC1);
    gray = new cv.Mat();
}

// ── Detection constants ────────────────────────────────────────
const AREA_MIN   = 150;
const AREA_MAX   = 80000;
const AR_MIN     = 0.4;
const AR_MAX     = 2.5;
const APPROX_EPS = 0.06;
const FILL_FRAC  = 0.35;   // Matched to Python omr_scanner.py threshold

function findSquareMarkers(binaryMat) {
    let contours  = new cv.MatVector();
    let hierarchy = new cv.Mat();
    cv.findContours(binaryMat, contours, hierarchy, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);
    let markers = [];
    for (let i = 0; i < contours.size(); i++) {
        let cnt  = contours.get(i);
        let area = cv.contourArea(cnt);
        if (area > AREA_MIN && area < AREA_MAX) {
            let peri   = cv.arcLength(cnt, true);
            let approx = new cv.Mat();
            cv.approxPolyDP(cnt, approx, APPROX_EPS * peri, true);
            if (approx.rows === 4) {
                let rect = cv.boundingRect(approx);
                let ar   = rect.width / rect.height;
                if (ar >= AR_MIN && ar <= AR_MAX) {
                    let Mv = cv.moments(cnt);
                    if (Mv.m00 > 0) {
                        let cx = Mv.m10 / Mv.m00;
                        let cy = Mv.m01 / Mv.m00;
                        markers.push({ x: cx, y: cy, area, rect });
                    }
                }
            }
            approx.delete();
        }
        cnt.delete();
    }
    contours.delete(); hierarchy.delete();
    return markers;
}

function pickCorners(markers, W, H) {
    if (markers.length < 4) return null;

    // Pick the 4 markers closest to the four corners of the frame
    const spec = [
        { name: 'TL', tx: 0, ty: 0 },
        { name: 'TR', tx: W, ty: 0 },
        { name: 'BL', tx: 0, ty: H },
        { name: 'BR', tx: W, ty: H },
    ];

    let picked = [], used = new Set();
    for (let corner of spec) {
        let best = -1, bestDist = Infinity;
        for (let j = 0; j < markers.length; j++) {
            if (used.has(j)) continue;
            let dx = markers[j].x - corner.tx, dy = markers[j].y - corner.ty;
            let d  = dx * dx + dy * dy;
            if (d < bestDist) { bestDist = d; best = j; }
        }
        if (best === -1) return null;
        used.add(best);
        picked.push({ ...markers[best], role: corner.name });
    }
    
    let tl = picked.find(p => p.role === 'TL');
    let tr = picked.find(p => p.role === 'TR');
    let bl = picked.find(p => p.role === 'BL');
    let br = picked.find(p => p.role === 'BR');

    // ── GEOMETRIC SANITY CHECKS ──
    let topWidth    = Math.hypot(tr.x - tl.x, tr.y - tl.y);
    let bottomWidth = Math.hypot(br.x - bl.x, br.y - bl.y);
    let leftHeight  = Math.hypot(bl.x - tl.x, bl.y - tl.y);
    let rightHeight = Math.hypot(br.x - tr.x, br.y - tr.y);

    let avgWidth  = (topWidth + bottomWidth) / 2;
    let avgHeight = (leftHeight + rightHeight) / 2;

    // 1. Minimum size: must fill at least 30% of the frame in both dimensions
    if (avgWidth < W * 0.30 || avgHeight < H * 0.30) {
        if (window.dbg && _frameCount % 30 === 0) {
            dbg('Reject: Too small (' + Math.round(avgWidth) + '/' + Math.round(W*0.30) + ', ' + Math.round(avgHeight) + '/' + Math.round(H*0.30) + ')', 'warn');
        }
        return null;
    }

    // 2. Aspect Ratio: A4 portrait W/H ≈ 0.707, allow 0.45 – 1.0 for camera tilt
    let aspectRatio = avgWidth / avgHeight;
    if (aspectRatio < 0.45 || aspectRatio > 1.0) {
        if (window.dbg && _frameCount % 30 === 0) {
            dbg('Reject: Aspect ' + aspectRatio.toFixed(2) + ' (need 0.45-1.0)', 'warn');
        }
        return null;
    }

    // 3. Parallelism: opposite sides must be similar length
    let widthRatio  = Math.min(topWidth, bottomWidth) / Math.max(topWidth, bottomWidth);
    let heightRatio = Math.min(leftHeight, rightHeight) / Math.max(leftHeight, rightHeight);
    if (widthRatio < 0.70 || heightRatio < 0.70) {
        if (window.dbg && _frameCount % 30 === 0) {
            dbg('Reject: Not parallel (w:' + widthRatio.toFixed(2) + ' h:' + heightRatio.toFixed(2) + ')', 'warn');
        }
        return null;
    }

    // 4. TL must be above BL, TR must be above BR (basic ordering)
    if (tl.y >= bl.y || tr.y >= br.y || tl.x >= tr.x || bl.x >= br.x) {
        if (window.dbg && _frameCount % 30 === 0) dbg('Reject: Corner order wrong', 'warn');
        return null;
    }

    return [tl, tr, bl, br];
}

// ── STABILITY CHECK: require N consecutive stable frames before scanning ──
const STABLE_FRAMES_NEEDED = 8;    // must see corners in same spot for 8 frames
const STABLE_MAX_DRIFT = 15;       // corners must not move more than 15px between frames
let _stableCount = 0;
let _lastCorners = null;

function checkStability(corners) {
    if (!_lastCorners) {
        _lastCorners = corners;
        _stableCount = 1;
        return false;
    }
    // Check if each corner is close to its previous position
    let maxDrift = 0;
    for (let i = 0; i < 4; i++) {
        let dx = corners[i].x - _lastCorners[i].x;
        let dy = corners[i].y - _lastCorners[i].y;
        let d  = Math.sqrt(dx*dx + dy*dy);
        if (d > maxDrift) maxDrift = d;
    }
    _lastCorners = corners;
    if (maxDrift <= STABLE_MAX_DRIFT) {
        _stableCount++;
    } else {
        _stableCount = 1;  // reset — camera moved
    }
    return _stableCount >= STABLE_FRAMES_NEEDED;
}

function resetStability() {
    _stableCount = 0;
    _lastCorners = null;
}

let _cooldown  = false;
let _frameCount = 0;

function processVideo() {
    if (!streaming) return;
    _frameCount++;
    let src = null;
    try {
        if (_frameCount === 1 && window.dbg) dbg('processVideo loop STARTED', 'ok');

        const vw = video.videoWidth, vh = video.videoHeight;
        if (!vw || !vh) { requestAnimationFrame(processVideo); return; }
        if (_captureCanvas.width !== vw || _captureCanvas.height !== vh) {
            if (window.dbg) dbg('Video resized to ' + vw + 'x' + vh + ', reinit', 'warn');
            initMats();
        }

        _captureCtx.drawImage(video, 0, 0, vw, vh);
        let imageData = _captureCtx.getImageData(0, 0, vw, vh);
        src = cv.matFromImageData(imageData);

        cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
        const W = src.cols, H = src.rows;

        let binary1 = new cv.Mat();
        cv.GaussianBlur(gray, binary1, new cv.Size(3, 3), 0);
        cv.adaptiveThreshold(binary1, binary1, 255, cv.ADAPTIVE_THRESH_GAUSSIAN_C, cv.THRESH_BINARY_INV, 15, 4);

        let canny = new cv.Mat();
        cv.GaussianBlur(gray, canny, new cv.Size(5, 5), 0);
        cv.Canny(canny, canny, 30, 120, 3, false);

        cv.bitwise_or(binary1, canny, dst);
        binary1.delete(); canny.delete();

        let kernel = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(3, 3));
        cv.morphologyEx(dst, dst, cv.MORPH_CLOSE, kernel);
        kernel.delete();

        let markers = findSquareMarkers(dst);
        let corners = (markers.length >= 4) ? pickCorners(markers, W, H) : null;

        // Log diagnostics every 30 frames
        if (_frameCount % 30 === 0 && window.dbg) {
            let areaList = markers.slice(0,6).map(m => Math.round(m.area)).join(',');
            dbg('f#' + _frameCount + ' ' + W + 'x' + H + ' sq=' + markers.length + 
                (markers.length ? ' a=[' + areaList + ']' : '') + 
                ' stable=' + _stableCount + '/' + STABLE_FRAMES_NEEDED,
                corners ? 'ok' : 'warn');
        }

        ctx.clearRect(0, 0, canvasOutput.width, canvasOutput.height);
        ctx.strokeStyle = 'rgba(255,165,0,0.6)';
        ctx.lineWidth   = 1;
        for (let m of markers) ctx.strokeRect(m.rect.x, m.rect.y, m.rect.width, m.rect.height);

        const rootEl = document.getElementById('root-container');

        if (corners) {
            // Draw green dots on detected corners
            for (let c of corners) {
                ctx.fillStyle = '#10B981';
                ctx.beginPath(); ctx.arc(c.x, c.y, 10, 0, 2 * Math.PI); ctx.fill();
                ctx.fillStyle = '#fff'; ctx.font = 'bold 11px sans-serif'; ctx.textAlign = 'center';
                ctx.fillText(c.role, c.x, c.y + 4);
            }

            // Draw stability progress bar
            let pct = Math.min(_stableCount / STABLE_FRAMES_NEEDED, 1.0);
            let barW = canvasOutput.width * 0.6;
            let barX = (canvasOutput.width - barW) / 2;
            let barY = canvasOutput.height - 40;
            ctx.fillStyle = 'rgba(0,0,0,0.5)';
            ctx.fillRect(barX, barY, barW, 12);
            ctx.fillStyle = pct >= 1.0 ? '#10B981' : '#FBBF24';
            ctx.fillRect(barX, barY, barW * pct, 12);
            ctx.strokeStyle = 'rgba(255,255,255,0.4)';
            ctx.strokeRect(barX, barY, barW, 12);

            let isStable = checkStability(corners);

            if (isStable && !_cooldown) {
                rootEl.classList.remove('error'); rootEl.classList.add('success');
                statusIndicator.textContent = '⏳ กำลังอ่านข้อมูลกระดาษคำตอบ...';
                processSheet(corners, W, H, src);
                resetStability();
            } else if (!_cooldown) {
                rootEl.classList.remove('error'); rootEl.classList.add('success');
                statusIndicator.textContent = 'เจอ 4 มุม ถือนิ่งๆ อีก ' + Math.max(0, STABLE_FRAMES_NEEDED - _stableCount) + ' เฟรม...';
            }
        } else {
            // No valid corners — reset stability counter
            resetStability();
            if (!_cooldown) {
                rootEl.classList.remove('success'); rootEl.classList.add('error');
                let hint = markers.length === 0 ? 'ไม่เห็นมุมเลย ขยับให้ marker ดำอยู่ในกรอบ'
                         : markers.length <  4  ? 'เห็น ' + markers.length + ' มุม ยังขาดอีก ' + (4 - markers.length) + ' มุม'
                         :                        'เห็นสี่เหลี่ยมแต่ไม่กางเป็นกรอบกระดาษ เล็งใหม่ช้าๆ';
                statusIndicator.textContent = hint;
                debugCanvas.style.display = 'none';
            }
        }
    } catch (err) {
        if (window.dbg) dbg('ERROR f#' + _frameCount + ': ' + (err.message || String(err)), 'err');
        console.error('OpenCV error:', err);
    }
    if (src && src.delete) src.delete();
    requestAnimationFrame(processVideo);
}

function processSheet(corners, W, H, frameMat) {
    let [tl, tr, bl, br] = corners;
    const outW = 600, outH = 848;
    let srcTri = null, dstTri = null, PM = null, warped = null, wGray = null, wBin = null;
    try {
        srcTri = cv.matFromArray(4, 1, cv.CV_32FC2, [tl.x, tl.y, tr.x, tr.y, br.x, br.y, bl.x, bl.y]);
        dstTri = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, outW, 0, outW, outH, 0, outH]);
        PM = cv.getPerspectiveTransform(srcTri, dstTri);
        warped = new cv.Mat();
        cv.warpPerspective(frameMat, warped, PM, new cv.Size(outW, outH), cv.INTER_LINEAR, cv.BORDER_CONSTANT, new cv.Scalar());
        wGray = new cv.Mat(); wBin = new cv.Mat();
        cv.cvtColor(warped, wGray, cv.COLOR_RGBA2GRAY);
        cv.threshold(wGray, wBin, 0, 255, cv.THRESH_BINARY_INV | cv.THRESH_OTSU);

        let rawAnswers   = readAllBubbles(wBin, outW, outH, warped);
        let rawStudentId = readStudentId(wBin, outW, outH, warped);
        let detectedSet  = readExamSet(wBin, outW, outH);

        debugCanvas.width = outW; debugCanvas.height = outH;
        debugCanvas.style.display = 'block';
        cv.imshow('debug-canvas', warped);

        // Draw debug overlay dots on the debug canvas
        let dbgCtx = debugCanvas.getContext('2d');
        drawBubbleDebugOverlay(dbgCtx, rawAnswers, outW, outH);

        let base64Image = debugCanvas.toDataURL('image/jpeg', 0.7);

        if (window.dbg) {
            let ansCount = Object.keys(rawAnswers).length;
            dbg('Scan result: SID=' + rawStudentId + ' set=' + (detectedSet || '-') + ' answers=' + ansCount, ansCount > 0 ? 'ok' : 'warn');
        }

        if (!isSubmitting) {
            if (scanMode === 'key') {
                if (Object.keys(rawAnswers).length === 0) {
                    const rootEl = document.getElementById('root-container');
                    if (rootEl) { rootEl.classList.remove('success'); rootEl.classList.add('error'); }
                    statusIndicator.textContent = '⚠️ ไม่พบการระบายคำตอบในกระดาษเฉลย กรุณาเล็งใหม่...';
                    statusIndicator.style.backgroundColor = 'rgba(245, 158, 11, 0.9)';
                    _cooldown = true;
                    setTimeout(() => { _cooldown = false; }, 1200);
                    return;
                }
                submitKey(JSON.stringify(rawAnswers), base64Image);
            } else {
                if (!rawStudentId || rawStudentId.includes('?') || rawStudentId.length < 11) {
                    const rootEl = document.getElementById('root-container');
                    if (rootEl) { rootEl.classList.remove('success'); rootEl.classList.add('error'); }
                    const isBlankSid = !rawStudentId || /^\?+$/.test(rawStudentId);
                    statusIndicator.textContent = isBlankSid
                        ? '⚠️ ยังไม่ได้ระบายรหัสนิสิต 11 หลัก'
                        : `⚠️ อ่านรหัสนิสิตไม่ครบ (${rawStudentId}) กรุณาถือกล้องนิ่งๆ...`;
                    statusIndicator.style.backgroundColor = 'rgba(245, 158, 11, 0.9)';
                    _cooldown = true;
                    setTimeout(() => { _cooldown = false; }, 1200);
                    return;
                }
                submitScore(rawStudentId, Object.keys(rawAnswers).length, JSON.stringify(rawAnswers), base64Image, detectedSet);
            }
        }
    } finally {
        if (srcTri) srcTri.delete(); if (dstTri) dstTri.delete(); if (PM) PM.delete();
        if (warped) warped.delete(); if (wGray)  wGray.delete();  if (wBin) wBin.delete();
    }
}

// ═══════════════════════════════════════════════════════════════
// BUBBLE LAYOUT — mirrors generate_pdf.php constants exactly
// outW=600 outH=848  =>  PX=600/210  PY=848/297
// ═══════════════════════════════════════════════════════════════
// Scale factors: warped space has outW = 600, outH = 848
// The 4 corner marker centers:
// TL at (9.0, 9.0) mm -> (0, 0) px
// BR at (201.0, 288.0) mm -> (599, 847) px
const _MK_SPAN_X = 192.0;
const _MK_SPAN_Y = 279.0;
const _OUT_W     = 600;
const _OUT_H     = 848;

function mm2px(mm, axis) {
    if (axis === 'x') {
        return (mm - 9.0) * (_OUT_W - 1) / _MK_SPAN_X;
    }
    return (mm - 9.0) * (_OUT_H - 1) / _MK_SPAN_Y;
}
function len2px(mm) {
    return mm * (_OUT_W - 1) / _MK_SPAN_X;
}

// Dynamic question count from PHP hidden input
function getQCount() {
    const el = document.getElementById('qCount');
    return el ? parseInt(el.value, 10) || 50 : 50;
}

// Section configurations matching generate_pdf.php
function getSections(q_count) {
    if (q_count === 150) return [{cols:5, rows:15, start:1}, {cols:5, rows:15, start:76}];
    if (q_count === 100) return [{cols:5, rows:10, start:1}, {cols:5, rows:10, start:51}];
    return [{cols:5, rows:10, start:1}]; // 50
}
function getSidDy(q_count) { return q_count === 150 ? 5.0 : 5.5; }
function getAnsDy(q_count) { return q_count === 150 ? 4.8 : 5.5; }
function getSectionGap(q_count) { return q_count === 150 ? 4.0 : 5.0; }

const _MARG      = 12.0;
const _BUB_R_MM  = 2.0;
const _BUB_DX_MM = 5.2;
const _SEC_MK_MM = 3.0;
const _BUB_PX    = len2px(_BUB_R_MM * 1.05);

const _sid_base_x_id  = 22.0;
const _sid_y_start_id = 61.0;

function snapToCircle(binMat, cx_px, cy_px, r_px, searchMargin) {
    if (!searchMargin) searchMargin = Math.max(5, Math.round(r_px * 0.8));
    const W = binMat.cols, H = binMat.rows;
    let x1 = Math.max(0, Math.round(cx_px - r_px - searchMargin));
    let y1 = Math.max(0, Math.round(cy_px - r_px - searchMargin));
    let x2 = Math.min(W - 1, Math.round(cx_px + r_px + searchMargin));
    let y2 = Math.min(H - 1, Math.round(cy_px + r_px + searchMargin));

    if (x2 <= x1 || y2 <= y1) return { x: cx_px, y: cy_px };

    let roiRect = new cv.Rect(x1, y1, x2 - x1, y2 - y1);
    let roi = binMat.roi(roiRect);
    let contours = new cv.MatVector();
    let hierarchy = new cv.Mat();

    let bestCenter = null;
    let bestDist = Infinity;

    try {
        cv.findContours(roi, contours, hierarchy, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);
        const minArea = Math.max(8, Math.pow(r_px * 0.4, 2) * Math.PI);
        const maxArea = Math.pow(r_px * 2.2, 2) * Math.PI;
        const expLocalX = cx_px - x1;
        const expLocalY = cy_px - y1;

        for (let i = 0; i < contours.size(); i++) {
            let cnt = contours.get(i);
            let area = cv.contourArea(cnt);
            if (area >= minArea && area <= maxArea) {
                let rect = cv.boundingRect(cnt);
                let ar = rect.width / (rect.height || 1);
                if (ar >= 0.6 && ar <= 1.6) {
                    let M = cv.moments(cnt);
                    if (M.m00 > 0) {
                        let lX = M.m10 / M.m00;
                        let lY = M.m01 / M.m00;
                        let dist = (lX - expLocalX) * (lX - expLocalX) + (lY - expLocalY) * (lY - expLocalY);
                        if (dist < bestDist) {
                            bestDist = dist;
                            bestCenter = { x: x1 + lX, y: y1 + lY };
                        }
                    }
                }
            }
            cnt.delete();
        }
    } catch(e) {
        // Fallback
    } finally {
        roi.delete();
        contours.delete();
        hierarchy.delete();
    }

    if (bestCenter && bestDist <= Math.pow(searchMargin * 1.5, 2)) {
        return bestCenter;
    }
    return { x: cx_px, y: cy_px };
}

function readAllBubbles(binMat, W, H, warpedMat) {
    const q_count = getQCount();
    const sections = getSections(q_count);
    const sid_dy = getSidDy(q_count);
    const ans_dy = getAnsDy(q_count);
    const sec_gap = getSectionGap(q_count);
    const opts = ['A','B','C','D','E'], n_opts = 5;
    const usable_w = 210.0 - _MARG * 2.0;
    const q_label_w = 9.0;
    let answers = {};

    const sid_block_bot = _sid_y_start_id + 9 * sid_dy + _BUB_R_MM + 2.0;
    const y_div2 = sid_block_bot + 2.0;
    let current_y = y_div2 + 3.0;

    for (let si = 0; si < sections.length; si++) {
        let sec = sections[si];
        let n_cols = sec.cols, rows = sec.rows, q_start = sec.start;
        let col_w_mm = usable_w / n_cols;
        let content_w = q_label_w + (n_opts - 1) * _BUB_DX_MM;
        let offset_x = (col_w_mm - content_w) / 2.0;
        let first_row_y = current_y + _SEC_MK_MM + 3.0;
        let q = q_start;

        for (let c = 0; c < n_cols && q <= q_count; c++) {
            let base_x_mm = _MARG + c * col_w_mm + offset_x;
            for (let r = 0; r < rows && q <= q_count; r++) {
                let qy_mm = first_row_y + r * ans_dy;
                let fills = [];
                for (let oi = 0; oi < n_opts; oi++) {
                    let bx_mm = base_x_mm + q_label_w + oi * _BUB_DX_MM;
                    let bx_px = Math.round(mm2px(bx_mm, 'x'));
                    let by_px = Math.round(mm2px(qy_mm,  'y'));
                    let r_px  = Math.round(_BUB_PX);

                    // Auto-snap to real circle
                    let snapped = snapToCircle(binMat, bx_px, by_px, r_px);
                    let sx = Math.round(snapped.x), sy = Math.round(snapped.y);

                    let x1 = Math.max(0, sx - r_px), y1 = Math.max(0, sy - r_px);
                    let x2 = Math.min(W-1, sx + r_px), y2 = Math.min(H-1, sy + r_px);
                    if (x2 <= x1 || y2 <= y1) { fills.push(0); continue; }
                    let roi = binMat.roi(new cv.Rect(x1, y1, x2-x1, y2-y1));
                    let frac = cv.countNonZero(roi) / (roi.rows * roi.cols);
                    roi.delete();
                    fills.push(frac);
                }

                let bestIdx = 0, bestFill = fills[0];
                for (let i = 1; i < fills.length; i++) {
                    if (fills[i] > bestFill) { bestFill = fills[i]; bestIdx = i; }
                }
                let secondBest = 0;
                for (let i = 0; i < fills.length; i++) {
                    if (i !== bestIdx && fills[i] > secondBest) secondBest = fills[i];
                }

                if (bestFill >= FILL_FRAC && (secondBest < 0.01 || bestFill / secondBest >= 1.6)) {
                    answers[q] = opts[bestIdx];
                }
                q++;
            }
        }
        let last_row_y = first_row_y + (rows - 1) * ans_dy;
        current_y = last_row_y + _BUB_R_MM + sec_gap;
    }
    return answers;
}

function readStudentId(binMat, W, H, warpedMat) {
    const q_count = getQCount();
    const sid_dy = getSidDy(q_count);
    const digits = 11, digit_rows = 10;
    const sid_base_x_mm = _sid_base_x_id;
    const sid_y_start_mm = _sid_y_start_id;

    let studentId = '';
    for (let col = 0; col < digits; col++) {
        let cx_mm = sid_base_x_mm + col * _BUB_DX_MM;
        let fills = [];
        for (let row = 0; row < digit_rows; row++) {
            let cy_mm = sid_y_start_mm + row * sid_dy;
            let bx_px = Math.round(mm2px(cx_mm, 'x'));
            let by_px = Math.round(mm2px(cy_mm,  'y'));
            let r_px  = Math.round(_BUB_PX);

            // Auto-snap to real circle
            let snapped = snapToCircle(binMat, bx_px, by_px, r_px);
            let sx = Math.round(snapped.x), sy = Math.round(snapped.y);

            let x1 = Math.max(0, sx - r_px), y1 = Math.max(0, sy - r_px);
            let x2 = Math.min(W-1, sx + r_px), y2 = Math.min(H-1, sy + r_px);
            if (x2 <= x1 || y2 <= y1) { fills.push(0); continue; }
            let roi = binMat.roi(new cv.Rect(x1, y1, x2-x1, y2-y1));
            let frac = cv.countNonZero(roi) / (roi.rows * roi.cols);
            roi.delete();
            fills.push(frac);
        }
        // Relative threshold: best must be strong AND clearly dominant
        let bestRow = 0, bestFill = fills[0];
        for (let i = 1; i < fills.length; i++) {
            if (fills[i] > bestFill) { bestFill = fills[i]; bestRow = i; }
        }
        let secondBest = 0;
        for (let i = 0; i < fills.length; i++) {
            if (i !== bestRow && fills[i] > secondBest) secondBest = fills[i];
        }

        if (bestFill >= FILL_FRAC && (secondBest < 0.01 || bestFill / secondBest >= 1.6)) {
            studentId += String(bestRow);
        } else {
            studentId += '?';
        }
    }
    return studentId;
}

function readExamSet(binMat, W, H) {
    const digits = 11;
    const key_x_mm = _sid_base_x_id + digits * _BUB_DX_MM + 8.0;
    const key_bub_x_mm = key_x_mm + 3.0;
    const key_start_y_mm = _sid_y_start_id + 3.0;
    const key_dy_mm = 7.0;
    const options = ['A', 'B', 'C', 'D'];
    const r_px = Math.round(_BUB_PX);

    let fills = [];
    for (let ki = 0; ki < options.length; ki++) {
        let ky_mm = key_start_y_mm + ki * key_dy_mm;
        let bx_px = Math.round(mm2px(key_bub_x_mm, 'x'));
        let by_px = Math.round(mm2px(ky_mm, 'y'));

        let snapped = snapToCircle(binMat, bx_px, by_px, r_px);
        let sx = Math.round(snapped.x), sy = Math.round(snapped.y);

        let x1 = Math.max(0, sx - r_px), y1 = Math.max(0, sy - r_px);
        let x2 = Math.min(W - 1, sx + r_px), y2 = Math.min(H - 1, sy + r_px);
        if (x2 <= x1 || y2 <= y1) { fills.push(0); continue; }
        let roi = binMat.roi(new cv.Rect(x1, y1, x2 - x1, y2 - y1));
        let frac = cv.countNonZero(roi) / (roi.rows * roi.cols);
        roi.delete();
        fills.push(frac);
    }

    let bestIdx = 0, bestFill = fills[0];
    for (let i = 1; i < fills.length; i++) {
        if (fills[i] > bestFill) { bestFill = fills[i]; bestIdx = i; }
    }
    let secondBest = 0;
    for (let i = 0; i < fills.length; i++) {
        if (i !== bestIdx && fills[i] > secondBest) secondBest = fills[i];
    }

    if (bestFill >= FILL_FRAC && (secondBest < 0.01 || bestFill / secondBest >= 1.6)) {
        return options[bestIdx];
    }
    return '';
}

// ── Debug overlay: draw red dots on warped image where bubbles are sampled ──
function drawBubbleDebugOverlay(dbgCtx, answers, W, H) {
    const q_count = getQCount();
    const sections = getSections(q_count);
    const sid_dy = getSidDy(q_count);
    const ans_dy = getAnsDy(q_count);
    const sec_gap = getSectionGap(q_count);
    const opts = ['A','B','C','D','E'], n_opts = 5;
    const usable_w = 210.0 - _MARG * 2.0;
    const q_label_w = 9.0;

    const sid_block_bot = _sid_y_start_id + 9 * sid_dy + _BUB_R_MM + 2.0;
    const y_div2 = sid_block_bot + 2.0;
    let current_y = y_div2 + 3.0;

    for (let si = 0; si < sections.length; si++) {
        let sec = sections[si];
        let n_cols = sec.cols, rows = sec.rows, q_start = sec.start;
        let col_w_mm = usable_w / n_cols;
        let content_w = q_label_w + (n_opts - 1) * _BUB_DX_MM;
        let offset_x = (col_w_mm - content_w) / 2.0;
        let first_row_y = current_y + _SEC_MK_MM + 3.0;
        let q = q_start;

        for (let c = 0; c < n_cols && q <= q_count; c++) {
            let base_x_mm = _MARG + c * col_w_mm + offset_x;
            for (let r = 0; r < rows && q <= q_count; r++) {
                let qy_mm = first_row_y + r * ans_dy;
                for (let oi = 0; oi < n_opts; oi++) {
                    let bx_mm = base_x_mm + q_label_w + oi * _BUB_DX_MM;
                    let bx_px = Math.round(mm2px(bx_mm, 'x'));
                    let by_px = Math.round(mm2px(qy_mm,  'y'));
                    let isSelected = answers[q] === opts[oi];
                    dbgCtx.fillStyle = isSelected ? 'rgba(16,185,129,0.7)' : 'rgba(255,0,0,0.3)';
                    dbgCtx.beginPath();
                    dbgCtx.arc(bx_px, by_px, isSelected ? 5 : 2, 0, 2 * Math.PI);
                    dbgCtx.fill();
                }
                q++;
            }
        }
        let last_row_y = first_row_y + (rows - 1) * ans_dy;
        current_y = last_row_y + _BUB_R_MM + sec_gap;
    }
}

// ════════════════════════════════════════════════════════════════
// SUBMISSION
// ════════════════════════════════════════════════════════════════
let scannedStudentIds = new Set();
let isSubmitting = false;
let examId   = document.getElementById('examId')?.value || document.querySelector('input[name="exam_id"]')?.value || 1;
let scanMode = 'student';

window.setScanMode = function(mode) {
    scanMode = mode;
    const btnStudent = document.getElementById('modeStudentBtn');
    const btnKey     = document.getElementById('modeKeyBtn');
    const pyBtnText  = document.getElementById('pyBtnText');
    const examSet    = document.getElementById('examSetScanner')?.value || 'A';

    if (mode === 'student') {
        if (btnStudent) btnStudent.className = 'px-4 py-2 rounded-full text-xs md:text-sm font-bold whitespace-nowrap bg-yellow-500 text-gray-900 shadow-md active:scale-95 transition-all';
        if (btnKey) btnKey.className     = 'px-4 py-2 rounded-full text-xs md:text-sm font-bold whitespace-nowrap text-gray-300 hover:text-white active:scale-95 transition-all';
        statusIndicator.textContent = 'โหมดตรวจกระดาษคำตอบนิสิต';
        statusIndicator.style.backgroundColor = 'rgba(0,0,0,0.7)';
        if (pyBtnText) pyBtnText.textContent = 'อัปโหลดรูปสแกน (Python)';
    } else {
        if (btnKey) btnKey.className     = 'px-4 py-2 rounded-full text-xs md:text-sm font-bold whitespace-nowrap bg-yellow-500 text-gray-900 shadow-md active:scale-95 transition-all';
        if (btnStudent) btnStudent.className = 'px-4 py-2 rounded-full text-xs md:text-sm font-bold whitespace-nowrap text-gray-300 hover:text-white active:scale-95 transition-all';
        statusIndicator.textContent = `โหมดสร้างเฉลยชุด ${examSet} (Scan as Key)`;
        statusIndicator.style.backgroundColor = 'rgba(37, 99, 235, 0.9)';
        if (pyBtnText) pyBtnText.textContent = `อัปโหลดเฉลยชุด ${examSet} (Python)`;
    }
};

async function submitKey(rawAnswers, imageBase64) {
    if (isSubmitting) return;
    isSubmitting = true; _cooldown = true;
    let examSet = document.getElementById('examSetScanner')?.value || 'A';
    statusIndicator.textContent = `กำลังบันทึกเฉลยชุด ${examSet}...`;
    statusIndicator.style.backgroundColor = 'rgba(37, 99, 235, 0.9)';
    
    const fd = new FormData();
    fd.append('exam_id', examId); 
    fd.append('exam_set', examSet); 
    fd.append('raw_answers', rawAnswers);
    if (imageBase64) fd.append('image', imageBase64);

    try {
        const res  = await fetchApi('api/scan_key.php', { method: 'POST', body: fd });
        const data = await res.json();
        if (data.status === 'success') {
            playBeep();
            const ansCount = data.answers_count || Object.keys(JSON.parse(rawAnswers || '{}')).length;
            statusIndicator.textContent = `บันทึกเฉลยชุด ${examSet} สำเร็จ! (${ansCount} ข้อ)`;
            statusIndicator.style.backgroundColor = 'rgba(16, 185, 129, 0.9)';

            if (typeof showToast === 'function') {
                showToast(`บันทึกเฉลยชุด ${examSet} สำเร็จ! (${ansCount} ข้อ, ตรวจใหม่ ${data.regraded_count || 0} คน)`, 'success');
            }

            if (typeof showScanResultModal === 'function') {
                showScanResultModal({
                    title: 'บันทึกเฉลยสำเร็จ!',
                    labelLeft: 'ชุดข้อสอบ',
                    valueLeft: 'ชุด ' + examSet,
                    labelRight: 'จำนวนข้อเฉลย',
                    valueRight: ansCount + ' ข้อ',
                    subText: data.regraded_count !== undefined ? `ตรวจคะแนนใหม่อัตโนมัติ: ${data.regraded_count} คน` : '',
                    image: imageBase64 || '',
                    editKeyUrl: `key_editor.php?exam_id=${examId}&set=${examSet}`
                });
            }
        } else {
            statusIndicator.textContent = data.message || 'บันทึกเฉลยไม่สำเร็จ';
            statusIndicator.style.backgroundColor = 'rgba(239, 68, 68, 0.9)';
            if (typeof showToast === 'function') showToast(data.message || 'บันทึกเฉลยไม่สำเร็จ', 'error');
        }
    } catch (e) {
        statusIndicator.textContent = 'ไม่สามารถเชื่อมต่อเซิร์ฟเวอร์ได้';
        statusIndicator.style.backgroundColor = 'rgba(239, 68, 68, 0.9)';
        if (typeof showToast === 'function') showToast('ไม่สามารถเชื่อมต่อเซิร์ฟเวอร์ได้', 'error');
    }
    setTimeout(() => { 
        isSubmitting = false; 
        _cooldown = false; 
        if (scanMode === 'key') {
            let activeSet = document.getElementById('examSetScanner')?.value || 'A';
            statusIndicator.textContent = `โหมดสร้างเฉลยชุด ${activeSet} - เล็งกล้องที่กระดาษเฉลย...`;
            statusIndicator.style.backgroundColor = 'rgba(37, 99, 235, 0.9)';
        } else {
            statusIndicator.style.backgroundColor = 'rgba(0,0,0,0.7)';
            statusIndicator.textContent = 'เล็งกล้องให้เห็นสี่เหลี่ยมครบ 4 มุม...';
            document.getElementById('root-container').classList.remove('success', 'error');
        }
    }, 3000);
}

async function submitScore(studentId, score, rawAnswers, imageBase64, detectedSet = '') {
    const isManual = (rawAnswers === null || rawAnswers === undefined || rawAnswers === '');
    rawAnswers  = isManual ? '' : rawAnswers;
    imageBase64 = imageBase64 || '';
    if (isSubmitting) return;
    if (!isManual && scannedStudentIds.has(studentId)) {
        statusIndicator.textContent = 'รหัสนิสิตนี้ตรวจไปแล้ว (สแกนซ้ำ)';
        statusIndicator.style.backgroundColor = 'rgba(239, 68, 68, 0.9)';
        
        // Fast cooldown reset for duplicates so it doesn't block the camera scan flow
        _cooldown = true;
        isSubmitting = true;
        setTimeout(() => {
            isSubmitting = false;
            _cooldown = false;
            statusIndicator.style.backgroundColor = 'rgba(0,0,0,0.7)';
            statusIndicator.textContent = 'เล็งกล้องให้เห็นสี่เหลี่ยมครบ 4 มุม...';
            document.getElementById('root-container').classList.remove('success', 'error');
        }, 1500);
        return;
    }
    isSubmitting = true; _cooldown = true;
    statusIndicator.textContent = 'กำลังบันทึกคะแนน...';
    let examSet = detectedSet || document.getElementById('examSetScanner')?.value || 'A';
    const fd = new FormData();
    fd.append('exam_id', examId); fd.append('student_id', studentId); fd.append('score', score);
    fd.append('exam_set', examSet); fd.append('raw_answers', rawAnswers); fd.append('image', imageBase64);
    try {
        const res  = await fetchApi('api/scores.php', { method: 'POST', body: fd });
        const data = await res.json();
        if (data.status === 'success') {
            scannedStudentIds.add(studentId);
            playBeep();
            statusIndicator.textContent = 'บันทึกคะแนนสำเร็จ';
            statusIndicator.style.backgroundColor = 'rgba(16, 185, 129, 0.9)';
            
            const calculatedScore = data.calculated_score !== undefined ? data.calculated_score : score;
            if (typeof showToast === 'function') {
                showToast(`บันทึกสำเร็จ! นิสิต: ${studentId} (คะแนน: ${calculatedScore})`, 'success');
            }

            if (typeof showScanResultModal === 'function') {
                showScanResultModal({
                    title: 'สำเร็จ!',
                    labelLeft: 'รหัสนิสิต',
                    valueLeft: studentId,
                    labelRight: 'คะแนนที่ได้',
                    valueRight: calculatedScore,
                    subText: isManual ? 'กรอกคะแนนด้วยตนเอง' : '',
                    image: imageBase64 || ''
                });
            }
        } else if (data.status === 'duplicate') {
            scannedStudentIds.add(studentId);
            statusIndicator.textContent = data.message;
            statusIndicator.style.backgroundColor = 'rgba(239, 68, 68, 0.9)';
        } else {
            statusIndicator.textContent = data.message || 'บันทึกคะแนนไม่สำเร็จ';
            statusIndicator.style.backgroundColor = 'rgba(239, 68, 68, 0.9)';
        }
    } catch (e) { 
        statusIndicator.textContent = 'ไม่สามารถเชื่อมต่อเซิร์ฟเวอร์ได้'; 
    }
    setTimeout(() => {
        isSubmitting = false; _cooldown = false;
        statusIndicator.style.backgroundColor = 'rgba(0,0,0,0.7)';
        statusIndicator.textContent = 'เล็งกล้องให้เห็นสี่เหลี่ยมครบ 4 มุม...';
        document.getElementById('root-container').classList.remove('success', 'error');
        const resultCard = document.getElementById('scanResultCard');
        if (resultCard) resultCard.classList.add('hidden');
    }, 2500);
}

// ── Manual Entry ──────────────────────────────────────────────
const manualModal     = document.getElementById('manualModal');
const btnManual       = document.getElementById('btnManual');
const btnCancelManual = document.getElementById('btnCancelManual');
const manualForm      = document.getElementById('manualForm');
if (btnManual) btnManual.addEventListener('click', () => manualModal.showModal());
if (btnCancelManual) btnCancelManual.addEventListener('click', () => manualModal.close());
if (manualModal) {
    manualModal.addEventListener('click', (e) => {
        const rect = manualModal.getBoundingClientRect();
        const isInDialog = (rect.top <= e.clientY && e.clientY <= rect.top + rect.height &&
                            rect.left <= e.clientX && e.clientX <= rect.left + rect.width);
        if (!isInDialog) manualModal.close();
    });
}
if (manualForm) {
    manualForm.addEventListener('submit', async e => {
        e.preventDefault();
        const studentId = document.getElementById('studentId').value;
        const score     = document.getElementById('score').value;
        manualModal.close();
        await submitScore(studentId, score, '', '');
        manualForm.reset();
    });
}
