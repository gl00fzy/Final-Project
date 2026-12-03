<?php
session_start();
header('Content-Type: application/json');
require_once '../config/database.php';

if (!isset($_SESSION['user_id'])) {
    echo json_encode(['status' => 'error', 'message' => 'Unauthorized']);
    exit;
}

$action = $_GET['action'] ?? ($_POST['action'] ?? '');
$user_id = $_SESSION['user_id'];

try {
    if ($action === 'list') {
        $stmt = $pdo->prepare("
            SELECT e.*, 'owner' AS access_type FROM exams e WHERE e.owner_id = ?
            UNION
            SELECT e.*, 'shared' AS access_type FROM exams e
            INNER JOIN exam_shares es ON es.exam_id = e.exam_id
            WHERE es.shared_to_user_id = ?
            ORDER BY created_at DESC
        ");
        $stmt->execute([$user_id, $user_id]);
        $exams = $stmt->fetchAll();
        echo json_encode(['status' => 'success', 'data' => $exams]);

    } elseif ($action === 'create' && $_SERVER['REQUEST_METHOD'] === 'POST') {
        if (!verify_csrf_token()) {
            echo json_encode(['status' => 'error', 'message' => 'Invalid or expired CSRF token']);
            exit;
        }

        $title = trim($_POST['exam_title'] ?? '');
        $code = trim($_POST['exam_code'] ?? '');
        $count = (int)($_POST['question_count'] ?? 50);

        if (empty($title)) {
            echo json_encode(['status' => 'error', 'message' => 'กรุณากรอกชื่อวิชา']);
            exit;
        }

        $stmt = $pdo->prepare("INSERT INTO exams (owner_id, exam_title, exam_code, question_count) VALUES (?, ?, ?, ?)");
        $stmt->execute([$user_id, $title, $code, $count]);
        echo json_encode(['status' => 'success']);

    } elseif ($action === 'save_key' && $_SERVER['REQUEST_METHOD'] === 'POST') {
        if (!verify_csrf_token()) {
            echo json_encode(['status' => 'error', 'message' => 'Invalid or expired CSRF token']);
            exit;
        }

        $exam_id = (int)($_POST['exam_id'] ?? 0);
        $answer_key = $_POST['answer_key'] ?? '{}';

        // Validate JSON format before saving
        $decoded_key = json_decode($answer_key, true);
        if ($answer_key !== '{}' && $decoded_key === null) {
            echo json_encode(['status' => 'error', 'message' => 'รูปแบบ JSON ของเฉลยไม่ถูกต้อง']);
            exit;
        }

        // Verify ownership or shared access
        $stmt = $pdo->prepare("
            SELECT exam_id FROM exams 
            WHERE exam_id = ? AND (
                owner_id = ? 
                OR EXISTS (SELECT 1 FROM exam_shares WHERE exam_id = ? AND shared_to_user_id = ?)
            )
        ");
        $stmt->execute([$exam_id, $user_id, $exam_id, $user_id]);
        if (!$stmt->fetch()) {
            echo json_encode(['status' => 'error', 'message' => 'ไม่พบชุดข้อสอบหรือคุณไม่มีสิทธิ์แก้ไข']);
            exit;
        }

        $stmt = $pdo->prepare("UPDATE exams SET answer_key = ? WHERE exam_id = ?");
        $stmt->execute([$answer_key, $exam_id]);

        // Auto-Regrade Phase 3
        require_once 'grading_engine.php';
        ensure_decimal_score_column($pdo);
        
        $scoreStmt = $pdo->prepare("SELECT score_id, raw_answers, exam_set FROM student_scores WHERE exam_id = ? AND raw_answers IS NOT NULL");
        $scoreStmt->execute([$exam_id]);
        $all_scores = $scoreStmt->fetchAll();

        $updateScoreStmt = $pdo->prepare("UPDATE student_scores SET score = ? WHERE score_id = ?");

        $regraded_count = 0;
        foreach ($all_scores as $s) {
            $raw = $s['raw_answers'];
            $set = $s['exam_set'] ?? 'A';
            
            $new_score = calculate_score($raw, $answer_key, $set, 0);
            
            $updateScoreStmt->execute([$new_score, $s['score_id']]);
            $regraded_count++;
        }

        echo json_encode(['status' => 'success', 'regraded_count' => $regraded_count]);

    } else {
        echo json_encode(['status' => 'error', 'message' => 'Invalid action']);
    }
} catch (PDOException $e) {
    safe_db_error($e);
}

