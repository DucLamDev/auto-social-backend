-- Tự giữ đăng nhập: lượt tự kiểm định kỳ cũng là một lượt kiểm tra đăng nhập.
-- Cột "source" tách lượt tự động ("keepalive") khỏi lượt Test bấm tay ("manual"); chỉ thêm cột.
ALTER TABLE "extension_login_checks" ADD COLUMN "source" TEXT NOT NULL DEFAULT 'manual';
