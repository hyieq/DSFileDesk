package org.hyieq.fnfiledesk;

import android.content.Context;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.StateListDrawable;
import android.util.TypedValue;
import android.view.Gravity;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;

/**
 * 保存位置面板里的文件夹行：米白圆角卡片 + 主题色图标磁贴 + 名称 + 箭头。
 *
 * <p>全部维度用程序算像素、字体大小用 setTextSize(SP)，不依赖 XML 里的 sp 解析，
 * 避免部分 ROM 上 sp 被系统字体缩放放大后把行撑得过于拥挤。
 */
final class PickerRowView extends LinearLayout {

    PickerRowView(Context context, String name, String hint, int softColor) {
        super(context);
        float d = context.getResources().getDisplayMetrics().density;

        setOrientation(HORIZONTAL);
        setGravity(Gravity.CENTER_VERTICAL);
        setBackground(rowBackground(d));
        setPadding(dp(d, 12), dp(d, 11), dp(d, 12), dp(d, 11));
        setMinimumHeight(dp(d, 64));

        ImageView icon = new ImageView(context);
        icon.setImageResource(R.drawable.ic_folder_pill);
        icon.setScaleType(ImageView.ScaleType.FIT_CENTER);
        GradientDrawable tile = new GradientDrawable();
        tile.setShape(GradientDrawable.RECTANGLE);
        tile.setCornerRadius(dp(d, 13));
        tile.setColor(softColor);
        icon.setBackground(tile);
        int iconSize = dp(d, 38);
        LayoutParams iconLp = new LayoutParams(iconSize, iconSize);
        iconLp.rightMargin = dp(d, 12);
        addView(icon, iconLp);

        LinearLayout texts = new LinearLayout(context);
        texts.setOrientation(VERTICAL);
        LayoutParams textLp = new LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f);

        TextView title = new TextView(context);
        title.setText(name);
        title.setTextColor(0xFF33344A);
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        title.setSingleLine(true);
        title.setEllipsize(android.text.TextUtils.TruncateAt.END);
        texts.addView(title);

        if (hint != null && !hint.isEmpty()) {
            TextView sub = new TextView(context);
            sub.setText(hint);
            sub.setTextColor(0xFF8A8DA1);
            sub.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
            LayoutParams subLp = new LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
            subLp.topMargin = dp(d, 2);
            texts.addView(sub, subLp);
        }
        addView(texts, textLp);

        TextView arrow = new TextView(context);
        arrow.setText("›");
        arrow.setTextColor(0xFFCFC6B4);
        arrow.setTextSize(TypedValue.COMPLEX_UNIT_SP, 20f);
        arrow.setGravity(Gravity.CENTER);
        LayoutParams arrowLp = new LayoutParams(dp(d, 18), LayoutParams.WRAP_CONTENT);
        addView(arrow, arrowLp);
    }

    private static int dp(float density, float value) {
        return Math.round(value * density);
    }

    /** 行背景：普通米白卡，按下时稍微深一点，明确可点 */
    private static StateListDrawable rowBackground(float d) {
        GradientDrawable normal = new GradientDrawable();
        normal.setShape(GradientDrawable.RECTANGLE);
        normal.setCornerRadius(dp(d, 18));
        normal.setColor(0xFFF4EFE6);

        GradientDrawable pressed = new GradientDrawable();
        pressed.setShape(GradientDrawable.RECTANGLE);
        pressed.setCornerRadius(dp(d, 18));
        pressed.setColor(0xFFEAE3D4);

        StateListDrawable states = new StateListDrawable();
        states.addState(new int[]{android.R.attr.state_pressed}, pressed);
        states.addState(new int[]{}, normal);
        return states;
    }
}
