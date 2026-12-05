#import <AppKit/AppKit.h>
#include <string.h>

// Draw the owning process's actual icon, including asset-catalog and custom icons.
char *tailtop_window_icon(pid_t pid) {
    @autoreleasepool {
        NSImage *icon = [NSRunningApplication runningApplicationWithProcessIdentifier:pid].icon;
        if (!icon) return NULL;

        NSBitmapImageRep *bitmap = [[NSBitmapImageRep alloc]
            initWithBitmapDataPlanes:NULL pixelsWide:96 pixelsHigh:96 bitsPerSample:8
            samplesPerPixel:4 hasAlpha:YES isPlanar:NO colorSpaceName:NSDeviceRGBColorSpace
            bytesPerRow:0 bitsPerPixel:0];
        NSGraphicsContext *ctx = [NSGraphicsContext graphicsContextWithBitmapImageRep:bitmap];
        if (!ctx) return NULL;
        [NSGraphicsContext saveGraphicsState];
        [NSGraphicsContext setCurrentContext:ctx];
        [icon drawInRect:NSMakeRect(0, 0, 96, 96) fromRect:NSZeroRect
               operation:NSCompositingOperationCopy fraction:1];
        [NSGraphicsContext restoreGraphicsState];
        NSData *png = [bitmap representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
        NSString *encoded = [png base64EncodedStringWithOptions:0];
        return encoded ? strdup(encoded.UTF8String) : NULL;
    }
}
