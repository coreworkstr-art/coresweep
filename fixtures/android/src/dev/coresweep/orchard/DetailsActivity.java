package dev.coresweep.orchard;

import android.app.Activity;
import android.os.Bundle;
import android.widget.*;

public class DetailsActivity extends Activity {
    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setFitsSystemWindows(true);
        setContentView(root);
        TextView title = new TextView(this);
        title.setText("Details");
        title.setTextSize(24);
        root.addView(title);
        // Bug: a missing value reaches the user.
        TextView owner = new TextView(this);
        owner.setText("Owner: null");
        root.addView(owner);
        Switch s = new Switch(this);
        s.setText("Water daily");
        s.setMinHeight(MainActivity.dp(this, 48));
        root.addView(s, new LinearLayout.LayoutParams(-1, -2));
        Button b = new Button(this);
        b.setAllCaps(false);
        b.setText("Measure height");
        b.setMinHeight(MainActivity.dp(this, 48));
        b.setOnClickListener(v -> owner.setText("Height: 4 m"));
        root.addView(b, new LinearLayout.LayoutParams(-1, -2));
    }
}
