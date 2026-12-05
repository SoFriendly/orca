#import <UIKit/UIKit.h>
#import <WebKit/WebKit.h>
#import <objc/runtime.h>

typedef enum { PointerHide, PointerMove, PointerClick, PointerSecondary } PointerAction;

// UIKit owns touches over the native rail. Forward the handle's touches in stable
// window coordinates so the same drag recognizer can drive both kinds of target.
@interface TailtopMouseHandle : UIView
@property(nonatomic, weak) WKWebView *web;
@end

@implementation TailtopMouseHandle
- (void)sendPhase:(NSString *)phase touch:(UITouch *)touch {
    CGPoint point = [touch locationInView:self.web];
    NSString *script = [NSString stringWithFormat:
        @"window.dispatchEvent(new CustomEvent('tailtop-mouse-touch',{detail:{phase:'%@',x:%f,y:%f}}))",
        phase, point.x, point.y];
    [self.web evaluateJavaScript:script completionHandler:nil];
}
- (void)touchesBegan:(NSSet<UITouch *> *)touches withEvent:(UIEvent *)event { [self sendPhase:@"down" touch:touches.anyObject]; }
- (void)touchesMoved:(NSSet<UITouch *> *)touches withEvent:(UIEvent *)event { [self sendPhase:@"move" touch:touches.anyObject]; }
- (void)touchesEnded:(NSSet<UITouch *> *)touches withEvent:(UIEvent *)event { [self sendPhase:@"up" touch:touches.anyObject]; }
- (void)touchesCancelled:(NSSet<UITouch *> *)touches withEvent:(UIEvent *)event { [self sendPhase:@"cancel" touch:touches.anyObject]; }
- (BOOL)accessibilityActivate {
    [self.web evaluateJavaScript:@"window.dispatchEvent(new Event('tailtop-mouse-click'))" completionHandler:nil];
    return YES;
}
@end

bool tailtop_pointer(WKWebView *web, double x, double y, double handleX, double handleY, uint64_t revision, PointerAction action) {
    static char cursorKey, handleKey, revisionKey;
    // A move already in transit when mouse mode closes must not recreate the overlay.
    NSNumber *latest = objc_getAssociatedObject(web, &revisionKey);
    if (revision < latest.unsignedLongLongValue) return true;
    if (revision > latest.unsignedLongLongValue) {
        objc_setAssociatedObject(web, &revisionKey, @(revision), OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    }
    TailtopMouseHandle *handle = objc_getAssociatedObject(web, &handleKey);
    CAShapeLayer *cursor = objc_getAssociatedObject(web, &cursorKey);
    if (action == PointerHide) {
        [handle removeFromSuperview];
        objc_setAssociatedObject(web, &handleKey, nil, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
        [cursor removeFromSuperlayer];
        objc_setAssociatedObject(web, &cursorKey, nil, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
        return false;
    }
    UIWindow *window = web.window;
    if (!window) return false;
    CGPoint point = [web convertPoint:CGPointMake(x, y) toView:window];
    if (action == PointerMove) {
        if (!handle) {
            handle = [[TailtopMouseHandle alloc] initWithFrame:CGRectMake(0, 0, 44, 44)];
            handle.web = web;
            handle.isAccessibilityElement = YES;
            handle.accessibilityLabel = @"Mouse handle";
            handle.accessibilityHint = @"Drag to move, tap to click, or hold to right-click.";
            handle.accessibilityTraits = UIAccessibilityTraitButton;
            UIView *dot = [[UIView alloc] initWithFrame:CGRectMake(6, 6, 32, 32)];
            dot.userInteractionEnabled = NO;
            dot.backgroundColor = [UIColor.blackColor colorWithAlphaComponent:0.5];
            dot.layer.cornerRadius = 16;
            dot.layer.borderWidth = 1.5;
            dot.layer.borderColor = [UIColor.whiteColor colorWithAlphaComponent:0.75].CGColor;
            dot.layer.shadowOpacity = 0.15;
            dot.layer.shadowRadius = 2;
            dot.layer.shadowOffset = CGSizeMake(0, 1);
            [handle addSubview:dot];
            [window addSubview:handle];
            objc_setAssociatedObject(web, &handleKey, handle, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
        }
        handle.center = [web convertPoint:CGPointMake(handleX, handleY) toView:window];
        if (!cursor) {
            cursor = [CAShapeLayer layer];
            UIBezierPath *arrow = [UIBezierPath bezierPath];
            [arrow moveToPoint:CGPointZero];
            [arrow addLineToPoint:CGPointMake(6, 20)];
            [arrow addLineToPoint:CGPointMake(10, 11)];
            [arrow addLineToPoint:CGPointMake(19, 8)];
            [arrow closePath];
            cursor.path = arrow.CGPath;
            cursor.fillColor = UIColor.blackColor.CGColor;
            cursor.strokeColor = UIColor.whiteColor.CGColor;
            cursor.lineWidth = 1.5;
            cursor.lineJoin = kCALineJoinRound;
            cursor.zPosition = 1;
            [window.layer addSublayer:cursor];
            objc_setAssociatedObject(web, &cursorKey, cursor, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
        }
        [CATransaction begin];
        [CATransaction setDisableActions:YES];
        cursor.position = point;
        [CATransaction commit];
        return true;
    }
    handle.userInteractionEnabled = NO;
    UIView *hit = [window hitTest:point withEvent:nil];
    handle.userInteractionEnabled = YES;
    if (!hit || [hit isDescendantOfView:web]) return false;
    if (action == PointerSecondary) return true; // Native rail controls only have a primary action.
    for (UIView *v = hit; v && v != window; v = v.superview) {
        if ([v accessibilityActivate]) return true;
        if ([v isKindOfClass:UIControl.class]) {
            UIControl *control = (UIControl *)v;
            if (control.enabled) {
                if (@available(iOS 17.4, *)) [control performPrimaryAction];
                else [control sendActionsForControlEvents:UIControlEventTouchUpInside];
            }
            return true;
        }
    }
    return true;
}
