import type { MenuDisplay } from "../pos/menu-display-classification.ts";
import { UNCLASSIFIED } from "../pos/menu-part.ts";
import { menuCostText } from "./menu-cost.ts";

export const displayClassificationText = {
  ko: {
    title: "메뉴 분류 관리", close: "닫기", scope: "레시피 목록의 표시 분류만 변경합니다.",
    search: "메뉴명 · 코드 · 분류 검색", selectVisible: "표시된 항목 선택", visible: (n: number) => `${n}개 메뉴`,
    selected: (n: number) => `${n}개 선택`, hidden: (n: number) => `필터 밖 ${n}개`, clear: "선택 해제",
    move: "분류 이동", restore: "기본 분류 복원", moveSelected: (n: number) => `선택 메뉴 이동 (${n})`,
    targets: (n: number) => `대상 메뉴 ${n}개`, targetPart: "이동할 파트", targetCategory: "이동할 카테고리",
    chooseCategory: "카테고리 선택", comparison: "변경 전후 확인", before: "변경 전", after: "변경 후",
    changed: (n: number) => `변경 ${n}개`, unchanged: (n: number) => `동일 ${n}개`, restored: (n: number) => `복원 ${n}개`,
    save: (n: number) => `이동 저장 (${n})`, saveRestore: (n: number) => `복원 저장 (${n})`,
    cancel: "취소", back: "선택으로 돌아가기", saving: "저장 중…", saved: "표시 분류를 저장했습니다.",
    savedLocation: "표시 위치", idle: "아직 저장된 변경이 없습니다.", confirmStage: "저장 전 확인 단계",
    default: "기본", custom: "사용자 변경", review: "검토 필요", original: "기본 분류",
    empty: "조건에 맞는 메뉴가 없습니다.", missing: "현재 편집할 수 없는 메뉴가 선택되어 있습니다. 선택을 다시 확인하세요.",
    conflict: "최신 분류나 상품 정보가 변경되었습니다. 다시 조회한 후 비교해 주세요.",
    uncertainty: "저장 응답을 확인하지 못했습니다. 같은 요청으로 재시도하거나 최신 상태를 조회하세요.",
    unavailable: "지금은 분류 저장을 사용할 수 없습니다.", rejected: "저장하지 못했습니다. 선택과 분류를 확인하세요.",
    refresh: "최신 상태 다시 조회", retry: "같은 요청 재시도", refreshed: "최신 상태를 불러왔습니다. 변경 전후를 다시 확인하세요.",
    historyChanged: "요청은 저장됐으며 이후 분류가 다시 변경되었습니다.", discard: "분류 선택과 입력을 닫을까요?",
  },
  vi: {
    title: "Quản lý phân loại", close: "Đóng", scope: "Chỉ thay đổi vị trí hiển thị trong danh sách công thức.",
    search: "Tìm tên · mã · danh mục", selectVisible: "Chọn mục hiển thị", visible: (n: number) => `${n} mục`,
    selected: (n: number) => `${n} đã chọn`, hidden: (n: number) => `${n} mục ngoài bộ lọc`, clear: "Bỏ chọn",
    move: "Chuyển mục", restore: "Về mặc định", moveSelected: (n: number) => `Chuyển mục (${n})`,
    targets: (n: number) => `${n} mục áp dụng`, targetPart: "Bộ phận đích", targetCategory: "Danh mục đích",
    chooseCategory: "Chọn danh mục", comparison: "Kiểm tra thay đổi", before: "Trước khi đổi", after: "Sau khi đổi",
    changed: (n: number) => `${n} thay đổi`, unchanged: (n: number) => `${n} giữ nguyên`, restored: (n: number) => `${n} về mặc định`,
    save: (n: number) => `Lưu chuyển mục (${n})`, saveRestore: (n: number) => `Lưu khôi phục (${n})`,
    cancel: "Hủy", back: "Quay lại danh sách chọn", saving: "Đang lưu…", saved: "Đã lưu phân loại hiển thị.",
    savedLocation: "Vị trí hiển thị", idle: "Chưa lưu thay đổi", confirmStage: "Kiểm tra trước khi lưu",
    default: "Mặc định", custom: "Tùy chỉnh", review: "Cần xem xét", original: "Phân loại mặc định",
    empty: "Không có mục phù hợp.", missing: "Có mục đã chọn hiện không thể sửa. Hãy kiểm tra lại lựa chọn.",
    conflict: "Phân loại hoặc thông tin món đã thay đổi. Hãy tải lại rồi kiểm tra thay đổi.",
    uncertainty: "Chưa nhận được phản hồi. Hãy gửi lại cùng yêu cầu hoặc tải trạng thái mới nhất.",
    unavailable: "Hiện chưa thể lưu phân loại.", rejected: "Không lưu được. Hãy kiểm tra mục và danh mục đã chọn.",
    refresh: "Tải trạng thái mới nhất", retry: "Gửi lại cùng yêu cầu", refreshed: "Đã tải lại. Hãy kiểm tra thay đổi trước khi lưu.",
    historyChanged: "Yêu cầu đã được lưu và phân loại có thay đổi sau đó.", discard: "Đóng và bỏ lựa chọn đang chỉnh sửa?",
  },
};

export function menuDisplayCategoryName(category: string, lang: keyof typeof displayClassificationText) {
  const label = menuCostText[lang].categories[category] ?? category;
  return category === UNCLASSIFIED ? label : `${category} ${label}`;
}

export function menuDisplayName(display: MenuDisplay, lang: keyof typeof displayClassificationText) {
  return `${menuCostText[lang].parts[display.part]} · ${menuDisplayCategoryName(display.category, lang)}`;
}
