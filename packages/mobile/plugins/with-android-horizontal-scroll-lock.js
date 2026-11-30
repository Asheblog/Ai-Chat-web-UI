const fs = require("node:fs");
const path = require("node:path");
const { withDangerousMod, withMainApplication } = require("@expo/config-plugins");

const DEFAULT_ANDROID_PACKAGE = "com.aichat.mobile";
const PACKAGE_REGISTRATION_LINE = "add(0, HorizontalPriorityScrollPackage())";
const PACKAGE_REGISTRATION_PATTERN = /add\(\s*0\s*,\s*HorizontalPriorityScrollPackage\(\)\s*\)/;
const PACKAGE_LIST_ANCHOR_PATTERN = /^([ \t]*)PackageList\(this\)\.packages\.apply\s*\{/m;

/**
 * 生成 Android 原生横向优先滚动包（HorizontalPriorityScrollPackage.kt）：
 *
 * 在表格/代码块/公式块等横向 ScrollView 上按双轴位移比例仲裁手势归属：
 * - ACTION_DOWN 若可横向滚动则先请求父级（FlatList / SwipeRefreshLayout）暂勿拦截；
 * - ACTION_MOVE 按 |dx| vs |dy| 与触控阈值早期锁定横向或释放给纵向滚动，避免拇指轻微上下抖动被竖向列表抢走。
 */
function renderHorizontalPriorityScrollKotlin(packageName = DEFAULT_ANDROID_PACKAGE) {
  return `package ${packageName}

import android.content.Context
import android.view.MotionEvent
import android.view.ViewConfiguration
import com.facebook.react.BaseReactPackage
import com.facebook.react.ViewManagerOnDemandReactPackage
import com.facebook.react.bridge.ModuleSpec
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.module.model.ReactModuleInfoProvider
import com.facebook.react.uimanager.ThemedReactContext
import com.facebook.react.uimanager.ViewManager
import com.facebook.react.views.scroll.FpsListener
import com.facebook.react.views.scroll.ReactHorizontalScrollView
import com.facebook.react.views.scroll.ReactHorizontalScrollViewManager
import kotlin.math.abs
import kotlin.math.max

class AxisPriorityHorizontalScrollView(
  context: Context,
  fpsListener: FpsListener? = null,
) : ReactHorizontalScrollView(context, fpsListener) {
  private val touchSlop = max(ViewConfiguration.get(context).scaledTouchSlop.toFloat(), 8f)
  private val horizontalSlop = touchSlop * 0.5f

  private var activePointerId = MotionEvent.INVALID_POINTER_ID
  private var downX = 0f
  private var downY = 0f
  private var axisLock = AXIS_UNDECIDED
  private var disallowActive = false

  override fun dispatchTouchEvent(ev: MotionEvent): Boolean {
    when (ev.actionMasked) {
      MotionEvent.ACTION_DOWN -> {
        resetTouchTracking()
        activePointerId = ev.getPointerId(0)
        downX = ev.x
        downY = ev.y
        val canScrollH = scrollEnabled && (canScrollHorizontally(-1) || canScrollHorizontally(1))
        if (canScrollH) {
          parent?.requestDisallowInterceptTouchEvent(true)
          disallowActive = true
        } else {
          parent?.requestDisallowInterceptTouchEvent(false)
        }
      }

      MotionEvent.ACTION_POINTER_UP -> {
        val pointerIndex = ev.actionIndex
        if (ev.getPointerId(pointerIndex) == activePointerId) {
          val newIndex = if (pointerIndex == 0) 1 else 0
          if (newIndex < ev.pointerCount) {
            activePointerId = ev.getPointerId(newIndex)
            downX = ev.getX(newIndex)
            downY = ev.getY(newIndex)
          }
        }
      }

      MotionEvent.ACTION_MOVE -> {
        if (disallowActive && axisLock == AXIS_UNDECIDED && activePointerId != MotionEvent.INVALID_POINTER_ID) {
          val pointerIndex = ev.findPointerIndex(activePointerId)
          if (pointerIndex >= 0) {
            val dx = abs(ev.getX(pointerIndex) - downX)
            val dy = abs(ev.getY(pointerIndex) - downY)
            if (dx >= horizontalSlop && dx >= dy * 0.85f) {
              axisLock = AXIS_HORIZONTAL
              parent?.requestDisallowInterceptTouchEvent(true)
            } else if (dy > touchSlop && dy > dx * 1.18f) {
              axisLock = AXIS_VERTICAL
              disallowActive = false
              parent?.requestDisallowInterceptTouchEvent(false)
            }
          }
        }
      }

      MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
        if (disallowActive) {
          parent?.requestDisallowInterceptTouchEvent(false)
        }
        resetTouchTracking()
      }
    }

    return super.dispatchTouchEvent(ev)
  }

  override fun onInterceptTouchEvent(ev: MotionEvent): Boolean {
    if (axisLock == AXIS_VERTICAL) {
      return false
    }
    return super.onInterceptTouchEvent(ev)
  }

  override fun onTouchEvent(ev: MotionEvent): Boolean {
    if (axisLock == AXIS_VERTICAL && ev.actionMasked == MotionEvent.ACTION_MOVE) {
      return false
    }
    return super.onTouchEvent(ev)
  }

  override fun onDetachedFromWindow() {
    resetTouchTracking()
    super.onDetachedFromWindow()
  }

  private fun resetTouchTracking() {
    activePointerId = MotionEvent.INVALID_POINTER_ID
    axisLock = AXIS_UNDECIDED
    disallowActive = false
  }

  companion object {
    private const val AXIS_UNDECIDED = 0
    private const val AXIS_HORIZONTAL = 1
    private const val AXIS_VERTICAL = 2
  }
}

class AxisPriorityHorizontalScrollViewManager(
  private val fpsListener: FpsListener? = null,
) : ReactHorizontalScrollViewManager(fpsListener) {
  override fun createViewInstance(context: ThemedReactContext): ReactHorizontalScrollView =
    AxisPriorityHorizontalScrollView(context, fpsListener)
}

class HorizontalPriorityScrollPackage : BaseReactPackage(), ViewManagerOnDemandReactPackage {
  override fun getModule(name: String, reactContext: ReactApplicationContext): NativeModule? = null

  override fun getReactModuleInfoProvider(): ReactModuleInfoProvider =
    ReactModuleInfoProvider { emptyMap() }

  override fun getViewManagers(reactContext: ReactApplicationContext): List<ModuleSpec> =
    listOf(ModuleSpec.viewManagerSpec { AxisPriorityHorizontalScrollViewManager() })

  override fun getViewManagerNames(reactContext: ReactApplicationContext): Collection<String> =
    listOf(ReactHorizontalScrollViewManager.REACT_CLASS)

  override fun createViewManager(
    reactContext: ReactApplicationContext,
    viewManagerName: String,
  ): ViewManager<*, *>? =
    if (viewManagerName == ReactHorizontalScrollViewManager.REACT_CLASS) {
      AxisPriorityHorizontalScrollViewManager()
    } else {
      null
    }
}
`;
}

/**
 * 幂等把 HorizontalPriorityScrollPackage 插到 PackageList(this).packages 首位（MainReactPackage 之前），
 * 以便 ReactInstance.getLazyViewManager("AndroidHorizontalScrollView") 优先命中定制 ViewManager。
 */
function applyHorizontalScrollPackageRegistration(contents) {
  if (typeof contents !== "string") {
    throw new Error("MainApplication.kt 内容无效，无法注册 HorizontalPriorityScrollPackage");
  }
  if (PACKAGE_REGISTRATION_PATTERN.test(contents)) {
    return contents;
  }

  const match = PACKAGE_LIST_ANCHOR_PATTERN.exec(contents);
  if (!match) {
    throw new Error(
      "无法在 MainApplication.kt 中定位 PackageList(this).packages.apply { 锚点",
    );
  }

  const newline = contents.includes("\r\n") ? "\r\n" : "\n";
  const indent = match[1];
  const insertAt = match.index + match[0].length;

  return (
    contents.slice(0, insertAt) +
    `${newline}${indent}  ${PACKAGE_REGISTRATION_LINE}` +
    contents.slice(insertAt)
  );
}

function withAndroidHorizontalScrollLock(config) {
  const packageName = config.android?.package || DEFAULT_ANDROID_PACKAGE;

  config = withDangerousMod(config, [
    "android",
    async (modConfig) => {
      const targetPath = path.join(
        modConfig.modRequest.platformProjectRoot,
        "app",
        "src",
        "main",
        "java",
        ...packageName.split("."),
        "HorizontalPriorityScrollPackage.kt",
      );
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, renderHorizontalPriorityScrollKotlin(packageName), "utf8");
      return modConfig;
    },
  ]);

  return withMainApplication(config, (mainApplicationConfig) => {
    if (mainApplicationConfig.modResults.language !== "kt") {
      throw new Error(
        `with-android-horizontal-scroll-lock 仅支持 Kotlin MainApplication.kt（当前: ${mainApplicationConfig.modResults.language}）`,
      );
    }
    mainApplicationConfig.modResults.contents = applyHorizontalScrollPackageRegistration(
      mainApplicationConfig.modResults.contents,
    );
    return mainApplicationConfig;
  });
}

module.exports = withAndroidHorizontalScrollLock;
module.exports.withAndroidHorizontalScrollLock = withAndroidHorizontalScrollLock;
module.exports.applyHorizontalScrollPackageRegistration = applyHorizontalScrollPackageRegistration;
module.exports.renderHorizontalPriorityScrollKotlin = renderHorizontalPriorityScrollKotlin;
