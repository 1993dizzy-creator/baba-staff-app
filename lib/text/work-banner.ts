export const workBannerText = {
  ko: {
    info: "안내", success: "성공", failure: "실패 또는 확인 필요",
    "follow-up": "작업 결과 · 후속 확인 필요",
    pending: "미처리 업무", urgent: "긴급 운영 장애",
    detailsOpen: "상세 보기", detailsClose: "상세 접기",
    moreInfo: "추가 안내 보기", lessInfo: "추가 안내 접기",
    count: (value: number) => `${value}건`,
  },
  vi: {
    info: "Thông tin", success: "Thành công", failure: "Thất bại hoặc cần xác nhận",
    "follow-up": "Kết quả thao tác · cần kiểm tra thêm",
    pending: "Việc chưa xử lý", urgent: "Sự cố vận hành khẩn cấp",
    detailsOpen: "Xem chi tiết", detailsClose: "Thu gọn chi tiết",
    moreInfo: "Xem thêm thông tin", lessInfo: "Thu gọn thông tin",
    count: (value: number) => `${value} mục`,
  },
} as const;

export const holidayGenerationHoldText = {
  ko: "공휴일 생성기를 보완할 때까지 실제 생성을 보류합니다.",
  vi: "Tạm hoãn tạo lịch ngày lễ cho đến khi hoàn tất việc cập nhật công cụ tạo ngày lễ.",
} as const;
