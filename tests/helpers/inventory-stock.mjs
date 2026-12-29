// How the 569 active stock items were filed on 2026-12-29 (read only): part, category, category_vi, count.
// Only the filing is real. Names and prices are made up; no count is built into the screen.
export const STOCK_FILING = `
kitchen|채소|Rau củ|33
kitchen|기타|Khác|48
kitchen|조미료|Gia vị|40
kitchen|치즈|Phô mai|30
kitchen|가공식품|Thực phẩm chế biến|20
kitchen|과일|Trái cây|18
kitchen|소스|Nước sốt|17
kitchen|식자재|Nguyên liệu|15
kitchen|육류|Thịt|12
kitchen|해산물|Hải sản|10
kitchen|튀김류|Đồ chiên|10
kitchen|스낵|Snack|8
kitchen|면류|Mì|7
kitchen|허브|Rau thơm|6
kitchen|건어물|Đồ khô|6
kitchen|유제품|Sản phẩm sữa|4
kitchen|기름|Dầu|3
kitchen|절임|Đồ ngâm|3
kitchen|버섯|Nấm|2
kitchen|견과류|Hạt|1
bar|리큐르|Liqueur|29
bar|기타|Khác|27
bar|위스키|Whisky|26
bar|컵·잔류|Ly cốc tách|21
bar|시럽|Syrup|17
bar|음료|Đồ uống|12
bar|진|Gin|10
bar|보드카|Vodka|7
bar|데킬라|Tequila|5
bar|럼|Rum|5
bar|비터|Bitters|4
bar|코냑|Cognac|4
bar||Ly cốc tách|2
bar|베르무트|Vermouth|2
bar|컵·잔류||1
hall|기타|Khác|6
hall|와인|Vang|5
hall|생맥주|Bia tươi|4
hall|병맥주|Bia chai|4
hall|음료|Đồ uống|4
hall|소주|Soju|3
hall|수제맥주|Bia thủ công|3
etc|기타|Khác|75`.trim().split('\n').map(line => { const [part, category, categoryVi, count] = line.split('|'); return { part, category, categoryVi, count: Number(count) }; });
const VEGETABLES = [['양파', 'Hành tây'], ['적양파', 'Hành tây tím'], ['감자', 'Khoai tây'], ['고구마', 'Khoai lang'], ['오이', 'Dưa chuột'], ['마늘', 'Tỏi bóc'], ['샬롯', 'Hành khô'], ['청경채', 'Cải chíp'], ['양배추', 'Bắp cải'], ['대파', 'Hành baro'], ['당근', 'Cà rốt'], ['토마토', 'Cà chua to']];
export const stockItems = (from = 1000) => STOCK_FILING.flatMap(row => Array.from({ length: row.count }, (_, i) => ({ row, i }))).map(({ row, i }, n) => {
  const [name, nameVi] = row.category === '채소' && VEGETABLES[i] || [`${row.category || row.categoryVi} ${i + 1}`, `${row.categoryVi || row.category} ${i + 1}`];
  const bottle = row.part === 'bar' && !['기타', '컵·잔류', ''].includes(row.category);
  return { id: from + n, name, nameVi, code: bottle && i % 3 === 0 ? `${row.categoryVi[0]}${i + 1}` : null, part: row.part, category: row.category, categoryVi: row.categoryVi, unit: bottle ? 'Chai' : 'Kg', price: i % 7 === 6 ? null : 20000 + n * 100, contentQuantity: bottle ? 700 : null, contentUnit: bottle ? 'ml' : null, isActive: true, priceDate: '2026-12-01' };
});
