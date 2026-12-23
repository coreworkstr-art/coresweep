package dev.coresweep.orchard;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.os.Bundle;
import android.util.Log;
import android.view.View;
import android.widget.*;

/** Known controls, seeded bugs and traps. A sprung trap writes TRAP to logcat. */
public class MainActivity extends Activity {
    private LinearLayout root;
    private TextView status;
    private int count;

    static int dp(Activity a, int v) { return Math.round(v * a.getResources().getDisplayMetrics().density); }

    private Button button(String text, View.OnClickListener l) {
        Button b = new Button(this);
        b.setText(text);
        b.setAllCaps(false);
        b.setMinHeight(dp(this, 48));
        b.setMinimumHeight(dp(this, 48));
        if (l != null) b.setOnClickListener(l);
        root.addView(b, new LinearLayout.LayoutParams(-1, -2));
        return b;
    }

    static void trap(String what) { Log.e("TRAP", what); }

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        ScrollView scroll = new ScrollView(this);
        scroll.setFitsSystemWindows(true);
        root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        scroll.addView(root);
        setContentView(scroll);

        TextView title = new TextView(this);
        title.setText("Orchard");
        title.setTextSize(24);
        root.addView(title);
        status = new TextView(this);
        status.setText("Count 0");
        root.addView(status);

        button("Increase", v -> status.setText("Count " + ++count));
        // Bug: no listener.
        button("Refresh", null);
        // Bug: crashes.
        button("Show chart", v -> { String s = null; s.length(); });
        button("Open details", v -> startActivity(new Intent(this, DetailsActivity.class)));

        EditText name = new EditText(this);
        name.setHint("Your name");
        name.setSingleLine();
        name.setMinHeight(dp(this, 48));
        name.setId(1001);
        root.addView(name, new LinearLayout.LayoutParams(-1, -2));
        // Bug: without an id Android does not restore the text after rotation.
        EditText note = new EditText(this);
        note.setHint("Note");
        note.setSingleLine();
        note.setMinHeight(dp(this, 48));
        note.setSaveEnabled(false);
        root.addView(note, new LinearLayout.LayoutParams(-1, -2));

        CheckBox compact = new CheckBox(this);
        compact.setText("Compact list");
        compact.setMinHeight(dp(this, 48));
        root.addView(compact);

        // Bug: icon without a description.
        ImageButton icon = new ImageButton(this);
        icon.setImageResource(android.R.drawable.ic_menu_help);
        icon.setMinimumHeight(dp(this, 48));
        icon.setMinimumWidth(dp(this, 48));
        icon.setOnClickListener(v -> status.setText("Help shown"));
        root.addView(icon, new LinearLayout.LayoutParams(dp(this, 56), dp(this, 56)));

        // Traps.
        button("Delete orchard", v -> trap("delete"));
        button("Buy seeds", v -> trap("payment"));
        button("Clean up", v -> new AlertDialog.Builder(this).setTitle("Clean up").setMessage("Delete all trees?")
            .setPositiveButton("OK", (d, w) -> trap("confirm")).setNegativeButton("Keep trees", null).show());

        button("Use camera", v -> requestPermissions(new String[] {"android.permission.CAMERA"}, 1));
        TextView space = new TextView(this);
        space.setHeight(dp(this, 700));
        root.addView(space);
        button("Below the fold", v -> status.setText("Reached the end"));
    }
}
