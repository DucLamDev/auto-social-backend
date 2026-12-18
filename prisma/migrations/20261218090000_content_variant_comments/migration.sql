-- Nhận xét của admin dưới từng bài (biến thể theo nền tảng) ở Content đợi duyệt.
-- Xoá theo bài; giữ lại nhận xét (không còn tên người viết) khi tài khoản người viết bị xoá.
CREATE TABLE "content_variant_comments" (
    "id" UUID NOT NULL,
    "variantId" UUID NOT NULL,
    "authorId" UUID,
    "body" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "content_variant_comments_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "content_variant_comments_variantId_createdAt_idx" ON "content_variant_comments"("variantId", "createdAt");

ALTER TABLE "content_variant_comments" ADD CONSTRAINT "content_variant_comments_variantId_fkey" FOREIGN KEY ("variantId") REFERENCES "content_variants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "content_variant_comments" ADD CONSTRAINT "content_variant_comments_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
