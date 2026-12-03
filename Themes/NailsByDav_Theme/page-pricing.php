<?php
/*
Template Name: Pricing Page
*/
get_header();
$pricing = array(
    array('plan' => 'Beginner', 'monthly' => '₦8,640', 'annual' => '₦103,680', 'detail' => 'Build your nail-tech foundations with the Beginner course.'),
    array('plan' => 'Intermediate', 'monthly' => '₦10,340', 'annual' => '₦124,080', 'detail' => 'Develop your skills further with the Intermediate course.'),
    array('plan' => 'Master', 'monthly' => '₦12,640', 'annual' => '₦151,680', 'detail' => 'Advance your technique with the Master course.'),
);
$enrollment_url = function_exists('nailsbydav_get_enrollment_url')
    ? nailsbydav_get_enrollment_url()
    : home_url('/student-area/');
?>

<main>
    <section class="page-header">
        <div class="container page-header-inner">
            <div>
                <span class="section-kicker">Pricing</span>
                <h1><?php echo esc_html(get_the_title() ?: 'Pricing'); ?></h1>
            </div>
        </div>
    </section>

    <section class="section">
        <div class="container">
            <div class="card-grid">
                <?php foreach ($pricing as $item) : ?>
                    <article class="product-card">
                        <div class="card-body">
                            <h3><?php echo esc_html($item['plan']); ?></h3>
                            <p><?php echo esc_html($item['detail']); ?></p>
                            <div class="price">
                                <div>Monthly: <?php echo esc_html($item['monthly']); ?>/month</div>
                                <div>Annual: <?php echo esc_html($item['annual']); ?>/year</div>
                            </div>
                            <div class="card-actions">
                                <a href="<?php echo esc_url($enrollment_url); ?>" class="button button-primary">Enroll</a>
                            </div>
                        </div>
                    </article>
                <?php endforeach; ?>
            </div>
        </div>
    </section>
</main>

<?php get_footer(); ?>
