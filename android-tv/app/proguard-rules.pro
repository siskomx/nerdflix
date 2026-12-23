# Called by name from Rust (server-android/src/lib.rs, library-core/jni).
-keep class com.nerdflix.host.NativeHost { *; }
-keep class com.nerdflix.host.HostDocuments { *; }
-keepclasseswithmembers class com.nerdflix.** { native <methods>; }
# Named in the manifest's meta-data.
-keep class com.nerdflix.tv.CastOpts { *; }
# The YouTube extractor runs scripts in Rhino, which finds its own classes by name.
-keep class org.mozilla.javascript.** { *; }
-keep class org.mozilla.classfile.** { *; }
-keep class org.schabi.newpipe.extractor.** { *; }
-dontwarn org.mozilla.javascript.tools.**
-dontwarn java.beans.**
-dontwarn javax.script.**
-dontwarn jdk.dynalink.**
-dontwarn com.google.re2j.**
-dontwarn org.jspecify.annotations.**
# Readable crash reports. The source is public.
-dontobfuscate
