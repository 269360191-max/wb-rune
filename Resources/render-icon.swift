import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

let resources = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
let files = FileManager.default
let colorSpace = CGColorSpace(name: CGColorSpace.sRGB)!

func color(_ hex: UInt32) -> CGColor {
    CGColor(
        red: CGFloat((hex >> 16) & 255) / 255,
        green: CGFloat((hex >> 8) & 255) / 255,
        blue: CGFloat(hex & 255) / 255,
        alpha: 1
    )
}

func render(_ size: Int, in canvas: CGFloat, _ draw: (CGContext) -> Void) -> CGImage {
    let context = CGContext(
        data: nil, width: size, height: size, bitsPerComponent: 8, bytesPerRow: 0,
        space: colorSpace, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    )!
    let scale = CGFloat(size) / canvas
    context.translateBy(x: 0, y: CGFloat(size))
    context.scaleBy(x: scale, y: -scale)
    draw(context)
    return context.makeImage()!
}

func drawRune(in context: CGContext, bounds: CGRect, ink: CGColor) {
    let shape = CGMutablePath()
    shape.move(to: CGPoint(x: 9, y: 21))
    shape.addLine(to: CGPoint(x: 19.5, y: 44))
    shape.addLine(to: CGPoint(x: 31, y: 27))
    shape.addLine(to: CGPoint(x: 42.5, y: 44))
    shape.addLine(to: CGPoint(x: 55, y: 17))

    context.saveGState()
    context.translateBy(x: bounds.minX, y: bounds.minY)
    context.scaleBy(x: bounds.width / 64, y: bounds.height / 64)
    context.setStrokeColor(ink)
    context.setLineCap(.round)
    context.setLineJoin(.round)
    context.setLineWidth(8)
    context.addPath(shape)
    context.strokePath()
    context.restoreGState()
}

func applicationIcon(_ size: Int) -> CGImage {
    render(size, in: 1024) { context in
        let tile = CGPath(
            roundedRect: CGRect(x: 100, y: 96, width: 824, height: 824),
            cornerWidth: 188, cornerHeight: 188, transform: nil
        )
        let fill = CGGradient(
            colorsSpace: colorSpace,
            colors: [color(0x17BFA7), color(0x087C67)] as CFArray,
            locations: [0, 1]
        )!
        context.saveGState()
        context.addPath(tile)
        context.clip()
        context.drawLinearGradient(
            fill, start: CGPoint(x: 200, y: 96), end: CGPoint(x: 825, y: 920), options: []
        )
        context.restoreGState()
        drawRune(in: context, bounds: CGRect(x: 228, y: 237, width: 568, height: 568), ink: color(0xF8FFFC))
    }
}

func writePNG(_ image: CGImage, to url: URL) {
    let output = CGImageDestinationCreateWithURL(url as CFURL, UTType.png.identifier as CFString, 1, nil)!
    CGImageDestinationAddImage(output, image, nil)
    precondition(CGImageDestinationFinalize(output), "Could not save \(url.path)")
}

let iconset = files.temporaryDirectory
    .appendingPathComponent(UUID().uuidString)
    .appendingPathExtension("iconset")
try files.createDirectory(at: iconset, withIntermediateDirectories: false)
defer { try? files.removeItem(at: iconset) }

for size in [16, 32, 128, 256, 512] {
    for scale in [1, 2] {
        let suffix = scale == 2 ? "@2x" : ""
        let target = iconset.appendingPathComponent("icon_\(size)x\(size)\(suffix).png")
        writePNG(applicationIcon(size * scale), to: target)
    }
}

let icon = Process()
icon.executableURL = URL(fileURLWithPath: "/usr/bin/iconutil")
icon.arguments = ["-c", "icns", iconset.path, "-o", resources.appendingPathComponent("AppIcon.icns").path]
try icon.run()
icon.waitUntilExit()
precondition(icon.terminationStatus == 0, "iconutil failed")

writePNG(applicationIcon(1024), to: resources.appendingPathComponent("AppIcon.png"))
writePNG(applicationIcon(32), to: resources.appendingPathComponent("AppIconSmall.png"))
let mark = render(256, in: 64) { context in
    drawRune(in: context, bounds: CGRect(x: 0, y: 0, width: 64, height: 64), ink: color(0xFFFFFF))
}
writePNG(mark, to: resources.appendingPathComponent("RuneMark.png"))
