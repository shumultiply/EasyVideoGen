#import <AppKit/AppKit.h>
#import <WebKit/WebKit.h>

API_AVAILABLE(macos(14.0))
static int32_t keepViewTreeActive(NSView *view) {
    if ([view isKindOfClass:WKWebView.class]) {
        WKPreferences *preferences = ((WKWebView *)view).configuration.preferences;
        preferences.inactiveSchedulingPolicy = WKInactiveSchedulingPolicyNone;
        return preferences.inactiveSchedulingPolicy == WKInactiveSchedulingPolicyNone ? 1 : 0;
    }
    int32_t count = 0;
    for (NSView *child in view.subviews) count += keepViewTreeActive(child);
    return count;
}

// 返回已关闭挂起的 WKWebView 数量；系统低于 macOS 14 时返回 -1。
int32_t keepWebViewsActive(void) {
    if (@available(macOS 14.0, *)) {
        __block int32_t count = 0;
        void (^run)(void) = ^{ @autoreleasepool {
            for (NSWindow *window in NSApp.windows) {
                if (window.contentView) count += keepViewTreeActive(window.contentView);
            }
        } };
        if ([NSThread isMainThread]) run();
        else dispatch_sync(dispatch_get_main_queue(), run);
        return count;
    }
    return -1;
}
