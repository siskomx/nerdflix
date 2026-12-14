export function makePdfFixture() {
  const pdfObjects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << >> /Contents 4 0 R >>",
    "<< /Length 16 >>\nstream\n0 0 100 100 re f\nendstream",
  ];
  let pdfSource = "%PDF-1.4\n";
  const offsets = pdfObjects.map((object, index) => {
    const offset = pdfSource.length;
    pdfSource += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return String(offset).padStart(10, "0") + " 00000 n \n";
  });
  const xref = pdfSource.length;
  pdfSource += `xref\n0 5\n0000000000 65535 f \n${offsets.join("")}trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdfSource);
}
