// SPDX-License-Identifier: MIT OR Apache-2.0
// Renders the app icon (1024x1024 PNG): the Tamil letter க (ka, as in கணக்கு "Kanakku") inside a selected
// spreadsheet cell on a midnight squircle with faint grid lines. Usage: swift make_icon.swift <out.png>
import AppKit
import CoreText

let size: CGFloat = 1024
let out = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "icon.png"
let cs = CGColorSpace(name: CGColorSpace.sRGB)!
let ctx = CGContext(data: nil, width: Int(size), height: Int(size), bitsPerComponent: 8, bytesPerRow: 0,
                    space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
func rgb(_ hex: UInt32, _ a: CGFloat = 1) -> CGColor {
    CGColor(srgbRed: CGFloat((hex >> 16) & 255) / 255, green: CGFloat((hex >> 8) & 255) / 255, blue: CGFloat(hex & 255) / 255, alpha: a)
}
func gradient(_ path: CGPath, _ top: CGColor, _ bottom: CGColor, _ rect: CGRect) {
    ctx.saveGState(); ctx.addPath(path); ctx.clip()
    let g = CGGradient(colorsSpace: cs, colors: [top, bottom] as CFArray, locations: [0, 1])!
    ctx.drawLinearGradient(g, start: CGPoint(x: rect.minX, y: rect.maxY), end: CGPoint(x: rect.maxX, y: rect.minY), options: [])
    ctx.restoreGState()
}

// macOS icon grid: 824 pt body centred in 1024, corner radius ~185, soft drop shadow
let body = CGRect(x: 100, y: 100, width: 824, height: 824)
let squircle = CGPath(roundedRect: body, cornerWidth: 186, cornerHeight: 186, transform: nil)
ctx.saveGState()
ctx.setShadow(offset: CGSize(width: 0, height: -12), blur: 28, color: rgb(0x000000, 0.35))
ctx.addPath(squircle); ctx.setFillColor(rgb(0x0B1020)); ctx.fillPath()
ctx.restoreGState()
gradient(squircle, rgb(0x1D2748), rgb(0x070A16), body)
// faint top sheen and edge
ctx.saveGState(); ctx.addPath(squircle); ctx.clip()
let sheen = CGGradient(colorsSpace: cs, colors: [rgb(0xFFFFFF, 0.10), rgb(0xFFFFFF, 0)] as CFArray, locations: [0, 1])!
ctx.drawLinearGradient(sheen, start: CGPoint(x: 512, y: 924), end: CGPoint(x: 512, y: 560), options: [])
ctx.restoreGState()
ctx.addPath(CGPath(roundedRect: body.insetBy(dx: 2, dy: 2), cornerWidth: 184, cornerHeight: 184, transform: nil))
ctx.setStrokeColor(rgb(0xFFFFFF, 0.08)); ctx.setLineWidth(4); ctx.strokePath()

// faint grid lines across the body, so it reads as a sheet
ctx.saveGState(); ctx.addPath(squircle); ctx.clip()
ctx.setStrokeColor(rgb(0xFFFFFF, 0.07)); ctx.setLineWidth(4)
var g: CGFloat = 112
while g < size { ctx.move(to: CGPoint(x: g, y: 0)); ctx.addLine(to: CGPoint(x: g, y: size)); ctx.move(to: CGPoint(x: 0, y: g)); ctx.addLine(to: CGPoint(x: size, y: g)); g += 160 }
ctx.strokePath()
ctx.restoreGState()

// the selected cell: electric blue, glowing, with a white selection ring and fill handle
let sel = CGRect(x: 262, y: 262, width: 500, height: 500)
let selPath = CGPath(roundedRect: sel, cornerWidth: 70, cornerHeight: 70, transform: nil)
ctx.saveGState()
ctx.setShadow(offset: .zero, blur: 80, color: rgb(0x38BDF8, 0.8))
ctx.addPath(selPath); ctx.setFillColor(rgb(0x38BDF8)); ctx.fillPath()
ctx.restoreGState()
gradient(selPath, rgb(0x2DD4BF), rgb(0x2563EB), sel)
ctx.addPath(CGPath(roundedRect: sel.insetBy(dx: -18, dy: -18), cornerWidth: 86, cornerHeight: 86, transform: nil))
ctx.setStrokeColor(rgb(0xFFFFFF, 0.95)); ctx.setLineWidth(14); ctx.strokePath()
let h: CGFloat = 56
let handle = CGRect(x: sel.maxX + 4 - h / 2, y: sel.minY - 4 - h / 2, width: h, height: h)
ctx.addPath(CGPath(roundedRect: handle, cornerWidth: 12, cornerHeight: 12, transform: nil))
ctx.setFillColor(rgb(0xFFFFFF)); ctx.fillPath()

// க, optically centred on its ink bounds
let font = CTFontCreateWithName("TamilSangamMN-Bold" as CFString, 560, nil)
let attrs: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: rgb(0xFFFFFF)]
let line = CTLineCreateWithAttributedString(NSAttributedString(string: "க", attributes: attrs))
let ink = CTLineGetBoundsWithOptions(line, .useGlyphPathBounds)
ctx.saveGState()
ctx.setShadow(offset: CGSize(width: 0, height: -6), blur: 16, color: rgb(0x0B1020, 0.45))
ctx.textPosition = CGPoint(x: sel.midX - ink.midX, y: sel.midY - ink.midY)
CTLineDraw(line, ctx)
ctx.restoreGState()

let img = ctx.makeImage()!
let rep = NSBitmapImageRep(cgImage: img)
try! rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: out))
print("wrote \(out)")
